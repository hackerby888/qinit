// The review screen sends on ↵. A second ↵ read before the screen redraws must not sign a second transfer.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { deriveIdentity, initK12, type LiteRpc } from "@qinit/core";
import { WalletView } from "../../src/commands/deploy-interact/explorer/wallet";

const SENDER_SEED = "a".repeat(55);
const RECEIVER_SEED = "b".repeat(55);
const emptyConfig = mkdtempSync(join(tmpdir(), "qinit-wallet-test-"));
const savedConfigHome = process.env.XDG_CONFIG_HOME;

beforeAll(async () => {
    await initK12();
    // the wallet prefills the sender from the saved seed; a test must never read the developer's own.
    process.env.XDG_CONFIG_HOME = emptyConfig;
});

afterAll(() => {
    if (savedConfigHome === undefined) {
        delete process.env.XDG_CONFIG_HOME;
    } else {
        process.env.XDG_CONFIG_HOME = savedConfigHome;
    }
    rmSync(emptyConfig, { recursive: true, force: true });
});

const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// a node that hands out the sender, holds its balance, moves one tick per reading and counts every broadcast.
function fakeNode() {
    let tick = 100;
    const broadcasts: Uint8Array[] = [];
    const rpc = {
        fundedSeeds: async () => ({ seeds: [], count: 0 }),
        fundedSeed: async () => SENDER_SEED,
        balance: async () => ({ balance: "1000", incomingAmount: "1000", outgoingAmount: "0" }),
        tickInfo: async () => ({ tick: tick++, epoch: 1 }),
        epochInfo: async () => ({ epochLastTick: 0 }),
        hurryToTick: async () => {},
        faultInfo: async () => null,
        txStatus: async () => ({ processed: true, found: true, moneyFlew: true, currentTick: tick }),
        broadcastTx: async (bytes: Uint8Array) => {
            broadcasts.push(bytes);
            return { ok: true, peersBroadcasted: 1, transactionId: `tx${broadcasts.length}` };
        },
    };

    return { rpc: rpc as unknown as LiteRpc, broadcasts };
}

// ink reads its keys with stdin.read() on each `readable`; every queued chunk is one key press.
function fakeTerminal() {
    const frames: string[] = [];
    const queue: string[] = [];
    const stdout = Object.assign(new EventEmitter(), {
        columns: 120,
        rows: 40,
        write: (frame: string) => {
            frames.push(frame);
            return true;
        },
    });
    const stdin = Object.assign(new EventEmitter(), {
        isTTY: true,
        setRawMode: () => {},
        setEncoding: () => {},
        ref: () => {},
        unref: () => {},
        read: () => queue.shift() ?? null,
    });
    const press = (...keys: string[]) => {
        queue.push(...keys);
        stdin.emit("readable");
    };
    const screen = () => stripVTControlCharacters(frames.filter((frame) => frame.trim().length > 0).at(-1) ?? "");

    return { stdout, stdin, press, screen };
}

async function until(condition: () => boolean, what: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) {
            return;
        }
        await pause(20);
    }
    throw new Error(`timed out waiting for ${what}`);
}

test("two ↵ read in one pass on the review screen send one transfer", async () => {
    const { rpc, broadcasts } = fakeNode();
    const terminal = fakeTerminal();
    const receiver = (await deriveIdentity(RECEIVER_SEED)).identity;

    const instance = render(
        <WalletView
            rpc={rpc}
            rpcBaseUrl="http://127.0.0.1:1"
            refreshToken={0}
            selected={0}
            contractNames={new Map()}
            contractIdls={new Map() as never}
            push={() => {}}
            rowCount={{ current: 0 }}
            openRow={{ current: () => {} }}
            bodyRows={30}
            columns={120}
            to={receiver}
            onExit={() => {}}
        />,
        {
            stdout: terminal.stdout as unknown as NodeJS.WriteStream,
            stdin: terminal.stdin as unknown as NodeJS.ReadStream,
            debug: true,
            patchConsole: false,
            exitOnCtrlC: false,
        },
    );

    try {
        await until(() => terminal.screen().includes("amount"), "the wallet fields");
        // sender and receiver are prefilled: ↵ twice reaches the amount, then the amount and ↵ open the review.
        terminal.press("\r");
        await pause(40);
        terminal.press("\r");
        await pause(40);
        terminal.press("5");
        await pause(40);
        await until(() => terminal.screen().includes("review"), "a complete form");
        terminal.press("\r");
        await until(() => /review\s/.test(terminal.screen()) && terminal.screen().includes("send"), "the review screen");

        // both presses are queued before ink gets to read either, as when the event loop was busy.
        terminal.press("\r", "\r");
        await until(() => broadcasts.length > 0, "the transfer");
        await pause(300);

        expect(broadcasts).toHaveLength(1);
    } finally {
        instance.unmount();
    }
}, 30_000);
