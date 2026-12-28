import { useEffect, useState } from "react";
import { Box, useApp } from "ink";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_PEER_PORT, LOOPBACK_HOST, LiteRpc, loadCoreWasmSlotLayout, loadManifest, readCurrent, updateCurrent } from "@qinit/core";
import {
    busyPorts,
    cachedReleaseRef,
    cachedNode,
    ensureNodeBinary,
    fetchNodeBinary,
    nodeStatus,
    nodeContracts,
    killNode,
    defaultNodeScratchDir,
    launchNode,
    launchSimulatorNode,
    runtimeLabel,
    waitTicking,
} from "../../ops/node";
import { loadConfig, resolveCompilerBackend, resolveFeeMode, resolveRuntime, resolveRpc, assertLoopbackRpc } from "../../config";
import { Header, Step, type StepState, Panel, KV, theme } from "../../ui";
import { jsonEnvelope, output, type CommandArguments } from "../../args";
import { prepareNodeRunCore } from "../../ops/node-core";
import { nodeAbiAdvice } from "../../ops/abi-advice";
import { portFromRpc } from "../../ops/serve";
import { prepareNodeRunWasiSdk } from "../../ops/node-wasi";

function resolveHttpPort(flag: string | undefined, rpcBaseUrl: string): number {
    if (flag === undefined || flag === "") {
        return portFromRpc(rpcBaseUrl);
    }
    const port = Number(flag);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--http-port must be a port number between 1 and 65535 (got ${JSON.stringify(flag)})`);
    }
    return port;
}

type Phase = { key: string; label: string; state: StepState; detail?: string };

export function NodeRun({ commandArgs }: { commandArgs: CommandArguments }) {
    const { exit } = useApp();
    const peerPort = Number(commandArgs.get("peer-port") || DEFAULT_PEER_PORT);
    const requestedRef = commandArgs.get("ref");
    const nodeBinaryOverride = commandArgs.get("node-bin");
    const offline = commandArgs.has("offline");
    const projectConfig = loadConfig();
    const rpcBaseUrl = resolveRpc(commandArgs.get("rpc"), projectConfig);
    const useSimulator = resolveRuntime(commandArgs.get("runtime")) === "simulator";
    const coreDirectory = commandArgs.get("core-dir") ?? (useSimulator && !requestedRef ? projectConfig.coreDir : undefined);
    const compiler = resolveCompilerBackend(commandArgs.get("compiler"));
    const fees = resolveFeeMode(commandArgs.get("fees"));
    const [steps, setSteps] = useState<Phase[]>([
        { key: "headers", label: "core headers", state: "pending" },
        { key: "node", label: "node binary", state: "pending" },
        { key: "wasi-sdk", label: "wasm compiler", state: "pending" },
        { key: "run", label: "node running", state: "pending" },
    ]);
    const [done, setDone] = useState<{
        ok: boolean;
        title: string;
        color: string;
        rows: [string, string][];
    } | null>(null);
    const set = (key: string, state: StepState, detail?: string) =>
        setSteps((ps) => ps.map((p) => (p.key === key ? { ...p, state, detail: detail ?? p.detail } : p)));

    useEffect(() => {
        (async () => {
            try {
                // An explicit core checkout bypasses the release manifest.
                set("headers", "active");
                const manifest = requestedRef && !offline && coreDirectory === undefined ? await loadManifest(requestedRef) : undefined;
                const preparedCore = await prepareNodeRunCore(
                    {
                        coreDir: coreDirectory,
                        nodeBinary: nodeBinaryOverride,
                        ref: requestedRef,
                        offline,
                        updateCurrent: useSimulator,
                    },
                    useSimulator,
                    manifest ? { loadManifest: async () => manifest } : {},
                );
                const { version, coreHeaders: currentHeaders } = preparedCore;
                set("headers", "ok", preparedCore.detail);
                const slotLayout = useSimulator ? loadCoreWasmSlotLayout(currentHeaders) : undefined;
                if (useSimulator && !slotLayout) {
                    throw new Error("simulator requires synced core headers for its Wasm slot layout");
                }

                // The simulator needs no node binary. An explicit ref selects the same manifest as headers.
                set("node", "active");
                let nodeBinary = "";
                let nodeVersion = version;
                if (useSimulator) {
                    set("node", "ok", "simulator — no binary");
                } else if (nodeBinaryOverride) {
                    nodeBinary = resolve(nodeBinaryOverride);
                    if (!existsSync(nodeBinary)) {
                        throw new Error(`--node-bin not found: ${nodeBinary}`);
                    }
                    set("node", "ok", `local ${nodeBinary}`);
                } else if (offline) {
                    const c = cachedNode();
                    if (!c) throw new Error("offline: no cached node — run `qinit node run` online first");
                    nodeBinary = c;
                    nodeVersion = readCurrent()?.nodeVersion ?? "cached";
                    set("node", "ok", "reuse cached");
                } else {
                    const node = manifest
                        ? {
                              ...(await fetchNodeBinary(requestedRef!, undefined, manifest, {
                                  updateCurrent: false,
                              })),
                              cached: false,
                          }
                        : await ensureNodeBinary(cachedNode() ? undefined : cachedReleaseRef(version), undefined, { updateCurrent: false });
                    nodeBinary = node.nodeBinaryPath;
                    nodeVersion = node.version;
                    set("node", "ok", node.cached ? `cached ${node.version}` : `ready ${node.version}`);
                }
                if (!useSimulator && !nodeBinaryOverride && nodeVersion !== version) {
                    throw new Error(`headers/node version drift (${version} != ${nodeVersion}) — run \`qinit setup\``);
                }
                if (!useSimulator) {
                    updateCurrent(
                        nodeBinaryOverride
                            ? { headersVersion: version, coreHeaders: currentHeaders }
                            : {
                                  headersVersion: version,
                                  coreHeaders: currentHeaders,
                                  nodeVersion,
                                  node: nodeBinary,
                              },
                    );
                }

                // wasm compiler: best-effort prefetch of the managed wasi-sdk; a configured or cached SDK is reused as is.
                set("wasi-sdk", "active");
                const sdk = await prepareNodeRunWasiSdk({
                    offline,
                    onProgress: (rc, tt) => set("wasi-sdk", "active", tt ? `${(rc / 1e6) | 0}/${(tt / 1e6) | 0} MB` : `${(rc / 1e6) | 0} MB`),
                });
                set("wasi-sdk", "ok", sdk.detail);

                // Run: reuse a node that's already ticking (keeps deployed state); else (re)launch.
                set("run", "active", "checking");
                assertLoopbackRpc(rpcBaseUrl);
                const st = await nodeStatus(rpcBaseUrl);
                const requestedBackend = useSimulator ? "simulator" : "core";
                const running = st.up && st.ticking ? await new LiteRpc(rpcBaseUrl).whoami() : undefined;
                const runningBackend = running?.backend;
                let scratch = "",
                    ok: boolean,
                    tick: number;
                if (st.up && st.ticking && runningBackend === requestedBackend && !commandArgs.has("restart")) {
                    ok = true;
                    tick = st.tick;
                    // a reused node is the version that started it, which an update since then left behind.
                    const staleAbi = running ? nodeAbiAdvice(running) : null;
                    set("run", "ok", `reused, ticking at ${tick}` + (staleAbi?.blocking ? ` — ⚠ ${staleAbi.text}` : ""));
                } else {
                    const why = !st.up
                        ? "no node"
                        : runningBackend && runningBackend !== requestedBackend
                          ? `${runningBackend} is running`
                          : st.ticking
                            ? "--restart"
                            : "node idle";
                    set("run", "active", `${why} → launching${useSimulator ? " simulator" : ""}`);
                    // the node this command names: `killNode()` with no argument kills whatever was
                    // launched last, which may be an unrelated node on another port.
                    await killNode(resolve(commandArgs.get("scratch-dir") || defaultNodeScratchDir()));
                    if (runningBackend && runningBackend !== requestedBackend && (await nodeStatus(rpcBaseUrl)).up) {
                        throw new Error(`${rpcBaseUrl} is served by an untracked ${runningBackend} node; stop it or choose another --rpc`);
                    }
                    const rpcPort = useSimulator ? portFromRpc(rpcBaseUrl) : resolveHttpPort(commandArgs.get("http-port"), rpcBaseUrl);
                    // core's peer port is compiled in (31841 on testnet), the simulator's follows --peer-port
                    const nodePeerPort = useSimulator ? peerPort : DEFAULT_PEER_PORT;
                    const busy = busyPorts([rpcPort, nodePeerPort]);
                    if (busy.length) {
                        throw new Error(
                            busy
                                .map((port) =>
                                    port === rpcPort
                                        ? `port ${port} (rpc) is already in use — stop the process holding it, or choose another with ${useSimulator ? "--rpc" : "--rpc / --http-port"}`
                                        : `port ${port} (peer) is already in use — stop the process holding it${useSimulator ? ", or choose another with --peer-port" : ""}`,
                                )
                                .join("\n"),
                        );
                    }
                    const launched = useSimulator
                        ? launchSimulatorNode({
                              scratchDirectory: commandArgs.get("scratch-dir"),
                              rpcBaseUrl: rpcBaseUrl,
                              peerPort,
                              preserveScratchContents: commandArgs.has("keep"),
                              tickMs: commandArgs.has("tick-ms") ? Number(commandArgs.get("tick-ms")) : undefined,
                              historyTicks: commandArgs.has("history-ticks") ? Number(commandArgs.get("history-ticks")) : undefined,
                              liteTicking: commandArgs.has("full-tick") ? false : undefined,
                              system: projectConfig.system,
                              compiler,
                              fees,
                              coreDirectory: currentHeaders,
                              slotBase: slotLayout!.slotBase,
                              slotCount: slotLayout!.slotCount,
                          })
                        : launchNode({
                              nodeBinary,
                              scratchDirectory: commandArgs.get("scratch-dir"),
                              nodeMode: commandArgs.get("node-mode"),
                              peers: commandArgs.get("peers"),
                              // default to the port --rpc already names, so the node and the client agree.
                              httpPort: resolveHttpPort(commandArgs.get("http-port"), rpcBaseUrl),
                              rpcBaseUrl,
                              preserveScratchContents: commandArgs.has("keep"),
                          });
                    scratch = launched.scratch;
                    const w = await waitTicking(rpcBaseUrl, Number(commandArgs.get("wait") || 90));
                    ok = w.ticking;
                    tick = w.tick;
                    if (w.ticking) {
                        set("run", "ok", `launched pid ${launched.pid}, ticking at ${tick}`);
                    } else set("run", "fail", `${w.exited ? "exited early" : "not ticking"} — see ${launched.log} (qinit node logs)`);
                }

                // Arm trace capture: a node released before it recorded by default still fills its ring, so a later `qinit debug` can look back.
                if (ok) {
                    const rpc = new LiteRpc(rpcBaseUrl);
                    const identity = await rpc.whoami();
                    if (identity.backend !== requestedBackend) {
                        throw new Error(`expected ${requestedBackend} at ${rpcBaseUrl}, got ${identity.backend}`);
                    }
                    await rpc.setDebug(true).catch(() => {});
                }

                // Trust the run verdict above; just read contracts once (no extra tick sampling).
                const contracts = await nodeContracts(rpcBaseUrl);
                const rows: [string, string][] = [
                    ["runtime", runtimeLabel(requestedBackend)],
                    ["version", version],
                    ["rpc", rpcBaseUrl],
                    ["tick", String(tick)],
                    ["contracts", contracts.length ? contracts.join(", ") : "(none)"],
                ];
                if (useSimulator) rows.splice(3, 0, ["peer", `${LOOPBACK_HOST}:${peerPort}`]);
                if (scratch) rows.push(["scratch", scratch]);
                setDone({
                    ok,
                    title: ok ? "node up ✓" : "node not ticking",
                    color: ok ? theme.ok : theme.warn,
                    rows,
                });
            } catch (e: any) {
                setSteps((ps) => ps.map((p) => (p.state === "active" ? { ...p, state: "fail" } : p)));
                setDone({
                    ok: false,
                    title: "node run failed",
                    color: theme.err,
                    rows: [["error", String(e?.message ?? e)]],
                });
            }
        })();
    }, []);
    useEffect(() => {
        if (done) {
            // an envelope, so a script reading ok:false has somewhere to look for why.
            if (output.json) {
                const rows = Object.fromEntries(done.rows);
                process.stdout.write(JSON.stringify(jsonEnvelope(done.ok, done.ok ? null : (rows.error ?? rows.detail ?? "node did not start"), rows)) + "\n");
            }
            process.exitCode = done.ok ? 0 : 1;
            const t = setTimeout(() => exit(), 50);
            return () => clearTimeout(t);
        }
    }, [done]);

    if (output.json) return null;
    return (
        <Box flexDirection="column">
            <Header cmd="node run" />
            {steps.map((p) => (
                <Step key={p.key} state={p.state} label={p.label} detail={p.detail} />
            ))}
            {done && (
                <Box marginTop={1}>
                    <Panel title={done.title} color={done.color}>
                        <KV rows={done.rows} full={!done.ok} />
                    </Panel>
                </Box>
            )}
        </Box>
    );
}
