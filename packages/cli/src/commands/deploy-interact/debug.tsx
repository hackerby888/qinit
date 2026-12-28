import { useEffect, useState, useRef } from "react";
import { Box, Text, useApp, useInput } from "ink";
import { LiteRpc, type DebugEntry, type DynamicContractRegistryEntry } from "@qinit/core";
import { describeTrace, type DecodedTrace } from "../../trace/format";
import { entryLabel } from "../../trace/entry-label";
import { TraceView, shownStateLines } from "../../trace/views";
import { loadConfig, loadConfiguredQpiHeader, resolveRpc } from "../../config";
import { loadContractIdls, type ContractIdls } from "../../contracts/idl-lookup";
import { siblingCalleeSources } from "../../contracts/registry";
import { traceDescendants } from "@qinit/proto";
import type { CalleeSource } from "@qinit/build";
import type { ContractIdl } from "@qinit/proto/contract-idl";
import { Header, Table, Spinner, theme, useFrame, useTerminalSize, type Column } from "../../ui";
import type { CommandArguments } from "../../args";

const TRACE_LIST_LIMIT = 500;
const TRACE_POLL_MS = 1200;
const TICK_TIME_ATTEMPTS = 2;
// Rows the shell owns above the body: the header with its margin, the status line, the body's margin.
const CHROME_ROWS = 4;
// Table refuses to shrink a column under 6, so LIST_COLS cannot render below 6×5 + 1 + five gaps; a narrower pane wraps every row instead.
const LIST_MIN_WIDTH = 41;
const LIST_WIDTH = 60;
// What the detail pane is owed before the list starts giving up columns for it.
const DETAIL_WIDTH = 50;
const LIST_COLS: Column[] = [
    { header: "time", max: 11, dim: true },
    { header: "tick", align: "right", max: 10 },
    { header: "contract", max: 14 },
    // A squeezed pane gives up the entry's name before its kind and number, which are what identify it.
    { header: "entry", max: 20, truncate: "end" },
    { header: "", max: 1 },
    { header: "exec", align: "right", max: 8, dim: true },
];

type TickClock = { tick: number; chainMs: number; resolvedAt: number };
type TickSample = { tick: number; at: number };

function latestTickClock(tickTimes: Iterable<TickClock>): TickClock | undefined {
    let latest: TickClock | undefined;
    for (const tickTime of tickTimes) {
        if (!latest || tickTime.chainMs > latest.chainMs || (tickTime.chainMs === latest.chainMs && tickTime.tick > latest.tick)) {
            latest = tickTime;
        }
    }
    return latest;
}

// A redeployed slot keeps its index and changes its code, and with it the state layout every trace is read against — so cached IDLs are keyed on both.
export function idlCacheKey(contracts: readonly DynamicContractRegistryEntry[]): string {
    return contracts
        .map((contract) => `${contract.index}:${contract.codeHash ?? ""}`)
        .sort()
        .join(",");
}

export function mergeTraceEntries<T extends { seq: number }>(previous: readonly T[], incoming: readonly T[], hidden: ReadonlySet<number>): T[] {
    const bySequence = new Map(previous.filter((entry) => !hidden.has(entry.seq)).map((entry) => [entry.seq, entry]));
    for (const entry of incoming) {
        if (!hidden.has(entry.seq)) {
            bySequence.set(entry.seq, entry);
        }
    }
    return [...bySequence.values()].sort((left, right) => right.seq - left.seq).slice(0, TRACE_LIST_LIMIT);
}

// the target's own frames and every frame that ran inside one of them: a callee belongs to the call that made it.
export function visibleForTarget(entries: readonly DebugEntry[], matches: (entry: DebugEntry) => boolean): DebugEntry[] {
    const own = entries.filter(matches);
    const nested = new Set(own.flatMap((frame) => traceDescendants(frame, entries, 0).map((descendant) => descendant.entry.seq)));
    return entries.filter((entry) => matches(entry) || nested.has(entry.seq));
}

export function traceSelectionIndex<T extends { seq: number }>(entries: readonly T[], selectedSeq: number | null): number {
    if (!entries.length) {
        return 0;
    }
    if (selectedSeq == null) {
        return 0;
    }
    const index = entries.findIndex((entry) => entry.seq === selectedSeq);
    return index < 0 ? entries.length - 1 : index;
}

export function formatTraceAge(tickMs?: number, chainNowMs?: number): string {
    if (tickMs == null || chainNowMs == null) {
        return "—";
    }

    const seconds = Math.max(0, Math.floor((chainNowMs - tickMs) / 1000));
    if (seconds < 5) return "now";
    if (seconds < 60) return `${seconds} sec ago`;

    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;

    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} hr ago`;

    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
}

const PACE_SAMPLES = 8;

// the tick-info samples the pace is read from: the last few on which the tick moved. A restarted node counts from a lower tick, so its pace starts over.
export function withTickSample(samples: TickSample[], sample: TickSample): TickSample[] {
    const last = samples[samples.length - 1];
    if (last && sample.tick <= last.tick) {
        return sample.tick < last.tick ? [sample] : samples;
    }
    return [...samples, sample].slice(-PACE_SAMPLES);
}

// A row's age from the node's pace: the simulator keeps no tick data for a tick without transactions (a delivered oracle notification always
// lands on one), so such a row is placed by its distance in ticks from the current tick. The pace is the median step: a stall or a burst moves a mean.
export function estimateTraceAgeMs(tick: number, samples: TickSample[], nowMs?: number): number | undefined {
    const last = samples[samples.length - 1];
    if (samples.length < 2 || nowMs == null || tick > last.tick) {
        return undefined;
    }
    const paces = samples.slice(1).map((sample, index) => (sample.at - samples[index].at) / (sample.tick - samples[index].tick));
    const msPerTick = paces.sort((left, right) => left - right)[Math.floor(paces.length / 2)];
    return Math.max(0, (last.tick - tick) * msPerTick + (nowMs - last.at));
}

// "~" marks an age placed by the node's pace rather than read from the tick's own timestamp.
export function formatEstimatedAge(ageMs?: number): string {
    if (ageMs == null) {
        return "—";
    }
    const age = formatTraceAge(0, ageMs);
    return age === "now" ? age : `~${age}`;
}

export function Debug({ commandArgs }: { commandArgs: CommandArguments }) {
    const target = commandArgs.get("contract") ?? commandArgs.positionals[0];
    const rpcBaseUrl = resolveRpc(commandArgs.get("rpc"), loadConfig());
    const { exit } = useApp();
    const rpc = useRef(new LiteRpc(rpcBaseUrl)).current;
    const [qpiHeader] = useState(() => {
        try {
            return loadConfiguredQpiHeader();
        } catch {
            return undefined;
        }
    });
    const [entries, setEntries] = useState<DebugEntry[]>([]);
    const [enabled, setEnabled] = useState(false);
    const [err, setErr] = useState("");
    const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
    const [tickTimes, setTickTimes] = useState<Map<number, TickClock>>(() => new Map());
    const [tickTimeRetry, setTickTimeRetry] = useState(0);
    const [showInternals, setShowInternals] = useState(false);
    const [idls, setIdls] = useState<ContractIdls>(() => new Map());
    const idlKey = useRef("");
    const selectedSeqRef = useRef<number | null>(null);
    const visibleEntriesRef = useRef<DebugEntry[]>([]);
    const hiddenSeqs = useRef(new Set<number>());
    const tickTimeAttempts = useRef(new Map<number, number>());
    const tickSamples = useRef<TickSample[]>([]);
    const mounted = useRef(true);
    const since = useRef(0);
    const reg = useRef<DynamicContractRegistryEntry[]>([]);
    const nameOf = (idx: number) => reg.current.find((c) => c.index === idx)?.name || String(idx);
    const { columns, rows } = useTerminalSize();
    useFrame(1000);

    const select = (seq: number | null) => {
        selectedSeqRef.current = seq;
        setSelectedSeq(seq);
    };

    useEffect(() => {
        mounted.current = true;
        let alive = true;
        rpc.setDebug(true)
            .then((r) => alive && setEnabled(r.enabled))
            .catch((e) => setErr(String(e?.message ?? e)));
        const poll = setInterval(async () => {
            rpc.tickInfo()
                .then(({ tick }) => {
                    tickSamples.current = withTickSample(tickSamples.current, { tick, at: performance.now() });
                })
                .catch(() => {});
            try {
                reg.current = (await rpc.dynRegistry()).contracts ?? [];
                // Entry names come from the IDLs, and resolving one can re-run the compiler — so they reload when a slot appears, leaves or is redeployed.
                const key = idlCacheKey(reg.current);
                if (key !== idlKey.current) {
                    idlKey.current = key;
                    loadContractIdls(rpc)
                        .then((loaded) => alive && setIdls(loaded))
                        .catch(() => {});
                }
                const t = await rpc.debugTrace(since.current, 200);
                if (!alive || !t.entries.length) return;
                since.current = t.entries.reduce((latest, entry) => Math.max(latest, entry.seq), since.current);
                setEntries((previous) => mergeTraceEntries(previous, t.entries, hiddenSeqs.current));
            } catch (e: any) {
                setErr(String(e?.message ?? e));
            }
        }, TRACE_POLL_MS);
        // Capture stays on after this view closes: the node records by default, and turning it off would blind the next session and any other client.
        return () => {
            mounted.current = false;
            alive = false;
            clearInterval(poll);
        };
    }, []);

    const matchesTarget = (entry: DebugEntry) => nameOf(entry.index).toLowerCase() === target!.toLowerCase() || String(entry.index) === target;
    const list = target ? visibleForTarget(entries, matchesTarget) : entries;
    visibleEntriesRef.current = list;

    // The frame is pinned to the terminal, so both panes size from what is left under the chrome. Ink cannot erase a frame taller than the screen.
    const bodyRows = Math.max(4, rows - 1 - CHROME_ROWS);
    const listWidth = Math.max(LIST_MIN_WIDTH, Math.min(LIST_WIDTH, columns - DETAIL_WIDTH - 2));
    const detailWidth = Math.max(20, columns - listWidth - 2);

    const selectedIndex = traceSelectionIndex(list, selectedSeq);
    const cur = list[selectedIndex];
    const listRows = Math.max(1, bodyRows - 1); // the table draws its own header row
    const start = Math.max(0, Math.min(selectedIndex - (listRows >> 1), list.length - listRows));
    const win = list.slice(start, start + listRows);

    const timestampTicks = [...new Set([entries[0]?.tick, ...win.map((entry) => entry.tick)])].filter(
        (tick): tick is number => tick != null && !tickTimes.has(tick) && (tickTimeAttempts.current.get(tick) ?? 0) < TICK_TIME_ATTEMPTS,
    );
    const timestampKey = timestampTicks.join(",");

    // The error banner stays up once a poll fails, so the exit code reports the same failure.
    useEffect(() => {
        if (err) process.exitCode = 1;
    }, [err]);

    useEffect(() => {
        if (!timestampTicks.length) {
            return;
        }

        for (const tick of timestampTicks) {
            tickTimeAttempts.current.set(tick, (tickTimeAttempts.current.get(tick) ?? 0) + 1);
        }
        Promise.all(
            timestampTicks.map(async (tick) => {
                try {
                    const timestamp = (await rpc.getTickData(tick))?.timestamp;
                    const seconds = Number(timestamp);
                    return [
                        tick,
                        timestamp && Number.isFinite(seconds) && seconds > 0 ? { tick, chainMs: seconds * 1000, resolvedAt: performance.now() } : null,
                    ] as const;
                } catch {
                    return [tick, null] as const;
                }
            }),
        ).then((resolved) => {
            if (!mounted.current) return;
            const found = resolved.filter((result): result is readonly [number, TickClock] => result[1] != null);
            if (found.length) {
                setTickTimes((previous) => {
                    const next = new Map(previous);
                    for (const [tick, tickTime] of found) next.set(tick, tickTime);
                    return next;
                });
            }
            if (resolved.some(([tick, tickTime]) => !tickTime && (tickTimeAttempts.current.get(tick) ?? 0) < TICK_TIME_ATTEMPTS)) {
                setTimeout(() => {
                    if (mounted.current) setTickTimeRetry((retry) => retry + 1);
                }, TRACE_POLL_MS);
            }
        });
    }, [timestampKey, tickTimeRetry]);

    useEffect(() => {
        const activeTicks = new Set(entries.map((entry) => entry.tick));
        for (const tick of tickTimeAttempts.current.keys()) {
            if (!activeTicks.has(tick)) tickTimeAttempts.current.delete(tick);
        }
        setTickTimes((previous) => {
            const anchor = latestTickClock(previous.values());
            if ([...previous.keys()].every((tick) => activeTicks.has(tick) || tick === anchor?.tick)) {
                return previous;
            }
            return new Map([...previous].filter(([tick]) => activeTicks.has(tick) || tick === anchor?.tick));
        });
    }, [entries]);

    const clockAnchor = latestTickClock(tickTimes.values());
    const paceSamples = tickSamples.current;
    const nowMs = performance.now();
    // the newest tick with a timestamp need not be the current one (on the simulator it rarely is), so its own age comes from the node's pace
    const anchorAgeMs = clockAnchor ? estimateTraceAgeMs(clockAnchor.tick, paceSamples, nowMs) : undefined;
    const chainNowMs = clockAnchor ? clockAnchor.chainMs + (anchorAgeMs ?? Math.max(0, nowMs - clockAnchor.resolvedAt)) : undefined;
    const traceAge = (tick: number) => {
        const known = tickTimes.get(tick);
        return known ? formatTraceAge(known.chainMs, chainNowMs) : formatEstimatedAge(estimateTraceAgeMs(tick, paceSamples, nowMs));
    };

    // isActive=false in a non-TTY (CI/pipe) → Ink skips raw mode instead of throwing; still renders + polls.
    useInput(
        (input, key) => {
            if (input === "q" || key.escape) {
                exit();
            } else if (key.ctrl && input === "t") {
                setShowInternals((shown) => !shown);
            } else if (key.upArrow && !key.shift) {
                const visible = visibleEntriesRef.current;
                const index = traceSelectionIndex(visible, selectedSeqRef.current);
                const next = Math.max(0, index - 1);
                select(next === 0 ? null : (visible[next]?.seq ?? null));
            } else if (key.downArrow && !key.shift) {
                const visible = visibleEntriesRef.current;
                const index = traceSelectionIndex(visible, selectedSeqRef.current);
                const next = Math.min(visible.length - 1, index + 1);
                select(next <= 0 ? null : (visible[next]?.seq ?? null));
            } else if (input === "x") {
                const visible = visibleEntriesRef.current;
                const index = traceSelectionIndex(visible, selectedSeqRef.current);
                const entry = visible[index];
                if (!entry) return;

                hiddenSeqs.current.add(entry.seq);
                const remaining = visible.filter((candidate) => candidate.seq !== entry.seq);
                visibleEntriesRef.current = remaining;
                setEntries((previous) => previous.filter((candidate) => candidate.seq !== entry.seq));
                const nextIndex = Math.min(index, remaining.length - 1);
                select(nextIndex <= 0 ? null : (remaining[nextIndex]?.seq ?? null));
            }
        },
        { isActive: Boolean(process.stdin.isTTY) },
    );

    // Fixed height keeps the frame repaintable. Sizing it to exactly `rows` makes the terminal scroll by one line, so the shell takes one less.
    return (
        <Box flexDirection="column" height={rows - 1}>
            <Header cmd="debug" />
            <Text dimColor wrap="truncate-end">
                {enabled ? "● capturing" : "toggle off"} · {list.length} calls · ↑/↓ select · x hide · ctrl+t {showInternals ? "hide" : "show"} internals · q
                quit
                {err ? "   err: " + err : ""}
            </Text>
            {list.length === 0 ? (
                <Box marginTop={1} flexDirection="column">
                    {enabled ? (
                        <Text color={theme.brand}>
                            <Spinner label="waiting for a contract invocation" />
                        </Text>
                    ) : (
                        <Text color={theme.warn}>capture is off — no traces will appear</Text>
                    )}
                    <Text dimColor>
                        {" "}
                        invoke a contract from another terminal: <Text color={theme.info}>qinit call</Text> (or <Text color={theme.info}>qinit deploy</Text>)
                    </Text>
                </Box>
            ) : (
                <Box marginTop={1} flexGrow={1}>
                    {/* flexShrink=0: without it a wide detail row would squeeze the list and wrap every table line. */}
                    <Box flexDirection="column" width={listWidth} flexShrink={0} marginRight={2}>
                        <Table
                            columns={LIST_COLS}
                            rows={win.map((e) => [
                                traceAge(e.tick),
                                String(e.tick),
                                nameOf(e.index),
                                entryLabel(e.kind, e.entry, idls.get(e.index)),
                                e.ok ? "✓" : "✗",
                                ((e.execNs / 1000) | 0) + "µs",
                            ])}
                            selected={selectedIndex - start}
                            rowColor={(i) => (!win[i].ok ? theme.err : undefined)}
                            width={listWidth}
                        />
                    </Box>
                    <Box flexDirection="column" flexGrow={1}>
                        {cur ? (
                            <Detail
                                e={cur}
                                name={nameOf(cur.index)}
                                entry={entryLabel(cur.kind, cur.entry, idls.get(cur.index))}
                                source={reg.current.find((c) => c.index === cur.index)?.source}
                                contractIdl={idls.get(cur.index)}
                                calleeSources={() => siblingCalleeSources(reg.current, cur.index, qpiHeader)}
                                qpiHeader={qpiHeader}
                                showInternals={showInternals}
                                width={detailWidth}
                                bodyRows={bodyRows}
                            />
                        ) : (
                            <Text dimColor>—</Text>
                        )}
                    </Box>
                </Box>
            )}
        </Box>
    );
}

function Detail({
    e,
    name,
    entry,
    source,
    contractIdl,
    calleeSources,
    qpiHeader,
    showInternals,
    width,
    bodyRows,
}: {
    e: DebugEntry;
    name: string;
    entry: string;
    source?: string;
    contractIdl?: ContractIdl;
    // asked for when a frame is decoded, not on every redraw: finding them parses the frame's source.
    calleeSources: () => readonly CalleeSource[];
    qpiHeader?: string;
    showInternals: boolean;
    width: number;
    bodyRows: number;
}) {
    const [v, setV] = useState<DecodedTrace | null>(null);
    const [stateOffset, setStateOffset] = useState(0);
    useEffect(() => {
        let alive = true;
        describeTrace(e, qpiHeader ? source : undefined, name, qpiHeader, contractIdl, calleeSources())
            .then((view) => {
                if (alive) setV(view);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [e.seq, contractIdl]);

    useEffect(() => setStateOffset(0), [e.seq, showInternals]);

    // Bounded by `width`, every row TraceView draws is exactly one line — so surrounding rows can be counted and the state block takes what is left.
    const fixedRows =
        2 + // the status line and the state block's own header
        1 + // the state block's ⋯ tail
        (e.kind === 1 ? 3 : 2) + // in, out, and a proc's caller
        (v?.cheats.reduce((count, cheat) => count + (cheat.blocks ? 2 : 1), 0) ?? 0) + // a print, and a block's one-line count
        (v?.logs.length ?? 0) +
        e.hostCalls.length +
        (e.trap ? 1 : 0);
    const stateRows = Math.max(1, bodyRows - fixedRows);
    const changed = v ? shownStateLines(v.stateDiff, showInternals).length : 0;

    useInput(
        (_, key) => {
            // shift+arrows because many laptops have no page keys; pgup/pgdn still work where they exist.
            if (key.pageDown || (key.shift && key.downArrow)) {
                setStateOffset((offset) => Math.min(offset + stateRows, Math.max(0, changed - stateRows)));
            } else if (key.pageUp || (key.shift && key.upArrow)) {
                setStateOffset((offset) => Math.max(0, offset - stateRows));
            }
        },
        { isActive: Boolean(process.stdin.isTTY) },
    );

    return (
        <Box flexDirection="column">
            {v ? (
                <TraceView
                    e={e}
                    name={name}
                    entry={entry}
                    view={v}
                    showInternals={showInternals}
                    internalsHint="ctrl+t"
                    maxStateRows={stateRows}
                    stateOffset={stateOffset}
                    width={width}
                />
            ) : (
                <Text dimColor>decoding…</Text>
            )}
        </Box>
    );
}
