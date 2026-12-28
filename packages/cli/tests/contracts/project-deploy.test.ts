import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EngineServer } from "@qinit/engine/server";
import { LiteRpc, WASM_ABI_VERSION } from "@qinit/core";
import { callFunction, invokeProcedure, TX_TICK_OFFSET } from "@qinit/proto";
import { deployProjectContracts } from "../../src/ops/project-deploy";
import { deploymentLog, type DeploymentNote } from "../../src/ops/deploy";

const core = process.env.QINIT_CORE?.trim();
const haveCore = !!core && existsSync(join(core, "src", "qpi", "qpi.h"));
const canListen = (() => {
    try {
        const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
        probe.stop(true);
        return true;
    } catch {
        return false;
    }
})();

test.skipIf(!haveCore || !canListen)(
    "project deploy auto-slots, deploys, and reuses a custom callee",
    async () => {
        const projectRoot = mkdtempSync(join(tmpdir(), "qinit-project-deploy-"));
        const contractsDir = join(projectRoot, "contracts");
        const outDir = join(projectRoot, "dist");
        const counterPath = join(contractsDir, "Counter.h");
        const proxyPath = join(contractsDir, "Proxy.h");
        mkdirSync(contractsDir);
        copyFileSync(resolve(import.meta.dir, "../../../../fixtures/Counter.h"), counterPath);
        copyFileSync(resolve(import.meta.dir, "../../../../fixtures/Proxy.h"), proxyPath);

        const server = new EngineServer();
        const handle = await server.start(0);
        const rpc = new LiteRpc(handle.rpcBaseUrl);
        let notes: DeploymentNote[] = [];
        const statuses = () => deploymentLog(notes).contracts.map(({ name, kind, status, source }) => ({ name, kind, status, source }));
        const deploy = () => {
            notes = [];
            return deployProjectContracts(
                {
                    projectRoot,
                    contractPath: proxyPath,
                    name: "Proxy",
                    core: core!,
                    rpcBaseUrl: handle.rpcBaseUrl,
                    outDir,
                    compiler: "typescript",
                    rpc,
                },
                (event) => {
                    if ("note" in event) {
                        notes.push(event);
                    }
                },
            );
        };

        try {
            const validProxySource = readFileSync(proxyPath, "utf8");
            writeFileSync(proxyPath, validProxySource.replace("output.value =", "output.missing ="));
            const failedBuild = await deploy();
            expect(failedBuild.ok).toBe(false);
            expect(failedBuild.deployments).toEqual([]);
            expect(statuses().find((contract) => contract.name === "Proxy")).toMatchObject({ kind: "main", status: "build failed" });
            expect((await rpc.dynRegistry()).contracts.some((contract) => contract.armed)).toBe(false);
            writeFileSync(proxyPath, validProxySource);

            const first = await deploy();
            expect(first.ok).toBe(true);
            expect(
                first.deployments.map(({ name, kind, action }) => ({
                    name,
                    kind,
                    action,
                })),
            ).toEqual([
                { name: "Counter", kind: "custom", action: "deployed" },
                { name: "Proxy", kind: "main", action: "deployed" },
            ]);

            expect(statuses()).toEqual([
                { name: "Counter", kind: "callee", status: "deployed", source: "contracts/Counter.h" },
                { name: "Proxy", kind: "main", status: "deployed", source: "contracts/Proxy.h" },
            ]);

            const counter = first.deployments[0];
            const proxy = first.deployments[1];
            expect(counter.slot).toBeLessThan(proxy.slot);
            expect(BigInt(await callFunction(rpc, proxy.slot, 1, "", "uint64"))).toBe(0n);

            const tick = (await rpc.tickInfo()).tick + TX_TICK_OFFSET;
            const invoked = await invokeProcedure({
                seed: "a".repeat(55),
                rpcBaseUrl: handle.rpcBaseUrl,
                contractIndex: proxy.slot,
                procedureId: 1,
                amount: 0,
                inputFormat: "",
                tick,
                confirm: true,
                rpc,
            });
            expect(invoked.included).toBe(true);
            expect(BigInt(await callFunction(rpc, proxy.slot, 1, "", "uint64"))).toBe(1n);

            const second = await deploy();
            expect(second.ok).toBe(true);
            expect(second.deployments[0]).toMatchObject({
                name: "Counter",
                action: "skipped",
            });
            expect(second.deployments[1]).toMatchObject({
                name: "Proxy",
                action: "updated",
            });
            expect(statuses().map(({ name, status }) => ({ name, status }))).toEqual([
                { name: "Counter", status: "unchanged" },
                { name: "Proxy", status: "updated" },
            ]);

            writeFileSync(counterPath, readFileSync(counterPath, "utf8").replace("+= 1", "+= 2"));
            const third = await deploy();
            expect(third.ok).toBe(true);
            expect(third.deployments[0]).toMatchObject({
                name: "Counter",
                slot: counter.slot,
                action: "updated",
            });
            const nextTick = (await rpc.tickInfo()).tick + TX_TICK_OFFSET;
            await invokeProcedure({
                seed: "a".repeat(55),
                rpcBaseUrl: handle.rpcBaseUrl,
                contractIndex: proxy.slot,
                procedureId: 1,
                amount: 0,
                inputFormat: "",
                tick: nextTick,
                confirm: true,
                rpc,
            });
            expect(BigInt(await callFunction(rpc, proxy.slot, 1, "", "uint64"))).toBe(3n);
        } finally {
            handle.stop();
            rmSync(projectRoot, { recursive: true, force: true });
        }
    },
    120_000,
);

test.skipIf(!haveCore || !canListen)(
    "a deploy to a throwaway chain records nothing, so it cannot claim another project's slot",
    async () => {
        const root = mkdtempSync(join(tmpdir(), "qinit-throwaway-deploy-"));
        const shared = await new EngineServer().start(0);
        const throwaway = await new EngineServer().start(0);
        const deploy = (project: string, rpcBaseUrl: string, recordIdl?: boolean) => {
            const projectRoot = join(root, project);
            const contractPath = join(projectRoot, "contracts", "Counter.h");
            mkdirSync(join(projectRoot, "contracts"), { recursive: true });
            copyFileSync(resolve(import.meta.dir, "../../../../fixtures/Counter.h"), contractPath);
            return deployProjectContracts(
                { projectRoot, contractPath, name: "Counter", core: core!, rpcBaseUrl, outDir: join(projectRoot, "dist"), compiler: "typescript", recordIdl },
                () => {},
            );
        };

        try {
            const owner = await deploy("owner", shared.rpcBaseUrl);
            expect(owner.error).toBeUndefined();
            expect(existsSync(join(root, "owner", "qinit.idl.json"))).toBe(true);

            const tested = await deploy("other", throwaway.rpcBaseUrl, false);
            expect(tested.error).toBeUndefined();
            expect(tested.slot).toBe(owner.slot);
            expect(existsSync(join(root, "other", "qinit.idl.json"))).toBe(false);

            const other = await deploy("other", shared.rpcBaseUrl);
            expect(other.ok).toBe(false);
            expect(other.error).toContain("this project never deployed");
        } finally {
            shared.stop();
            throwaway.stop();
            rmSync(root, { recursive: true, force: true });
        }
    },
    120_000,
);

// a second project that calls the same Counter met a refusal whose two ways out both act on Main.
test.skipIf(!haveCore || !canListen)(
    "a callee another project deployed is reused when its code is the same, and refused with its own way out when it differs",
    async () => {
        const root = mkdtempSync(join(tmpdir(), "qinit-foreign-callee-"));
        const node = await new EngineServer().start(0);
        const fixture = (name: string) => resolve(import.meta.dir, "../../../../fixtures", name);
        const project = (name: string, main: string, editCounter?: (source: string) => string) => {
            const projectRoot = join(root, name);
            mkdirSync(join(projectRoot, "contracts"), { recursive: true });
            const counterPath = join(projectRoot, "contracts", "Counter.h");
            writeFileSync(counterPath, (editCounter ?? ((source) => source))(readFileSync(fixture("Counter.h"), "utf8")));
            if (main !== "Counter") {
                copyFileSync(fixture(`${main}.h`), join(projectRoot, "contracts", `${main}.h`));
            }
            return deployProjectContracts(
                {
                    projectRoot,
                    contractPath: join(projectRoot, "contracts", `${main}.h`),
                    name: main,
                    core: core!,
                    rpcBaseUrl: node.rpcBaseUrl,
                    outDir: join(projectRoot, "dist"),
                    compiler: "typescript",
                },
                () => {},
            );
        };

        try {
            const owner = await project("owner", "Counter");
            expect(owner.error).toBeUndefined();

            const otherCode = await project("other", "Proxy", (source) => source.replace("+= 1", "+= 2"));
            expect(otherCode.ok).toBe(false);
            expect(otherCode.deployments).toEqual([]);
            expect(otherCode.error).toContain(`slot ${owner.slot} already runs a 'Counter' this project never deployed`);
            expect(otherCode.error).toContain(`\`qinit deploy --callee Counter=contracts/Counter.h@${owner.slot}\``);

            const sameCode = await project("same", "Proxy");
            expect(sameCode.error).toBeUndefined();
            expect(sameCode.deployments.map(({ name, slot, action }) => ({ name, slot, action }))).toEqual([
                { name: "Counter", slot: owner.slot!, action: "skipped" },
                { name: "Proxy", slot: owner.slot! + 1, action: "deployed" },
            ]);
        } finally {
            node.stop();
            rmSync(root, { recursive: true, force: true });
        }
    },
    120_000,
);

// a node started before an update used to be found out by a link error, or by a refusal after the whole upload.
test.skipIf(!haveCore || !canListen)("a node that speaks another wasm ABI is named before anything is built, an older simulator in the error it causes", async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "qinit-node-abi-"));
    const contractPath = join(projectRoot, "contracts", "Counter.h");
    mkdirSync(join(projectRoot, "contracts"));
    copyFileSync(resolve(import.meta.dir, "../../../../fixtures/Counter.h"), contractPath);
    const node = await new EngineServer().start(0);
    const rpc = Object.assign(new LiteRpc(node.rpcBaseUrl), { whoami: async () => ({ backend: "simulator" as const, abi: WASM_ABI_VERSION - 1 }) });

    try {
        const deploy = deployProjectContracts(
            { projectRoot, contractPath, name: "Counter", core: core!, rpcBaseUrl: node.rpcBaseUrl, outDir: join(projectRoot, "dist"), compiler: "typescript", rpc },
            () => {},
        );

        await expect(deploy).rejects.toThrow(`the running simulator speaks wasm ABI ${WASM_ABI_VERSION - 1}, this qinit builds ABI ${WASM_ABI_VERSION}`);
        expect(existsSync(join(projectRoot, "dist"))).toBe(false);

        // a simulator too old to report its ABI is deployed to, and a failure there carries the restart advice in the error itself.
        const silent = Object.assign(new LiteRpc(node.rpcBaseUrl), {
            whoami: async () => ({ backend: "simulator" as const }),
            directDeploy: async () => {
                throw new Error("direct-deploy failed: import function lhost:payDividend must be callable");
            },
        });
        const failed = await deployProjectContracts(
            { projectRoot, contractPath, name: "Counter", core: core!, rpcBaseUrl: node.rpcBaseUrl, outDir: join(projectRoot, "dist"), compiler: "typescript", rpc: silent },
            () => {},
        );
        expect(failed.ok).toBe(false);
        expect(failed.error).toContain("lhost:payDividend must be callable — the running simulator was started by an older qinit");
        expect(failed.error).toContain("`qinit node run --restart`");
    } finally {
        node.stop();
        rmSync(projectRoot, { recursive: true, force: true });
    }
}, 120_000);
