// One file open is not the state a developer is in. `contractPrefixPath` is a module global set by whichever
// contract was last regenerated, and switching tabs fires no open event — so these measure what survives.
const assert = require("node:assert");
const fs = require("node:fs");
const vscode = require("vscode");
const { clangdClient, clangdRunning, open, wsUri, labelOf, completionItems, completionLabels, resolvedMemberLabels, stableLabels, sleep } = require("../campaign-lib");

const METER = "contracts/Meter.h";
const FEED = "contracts/Feed.h";

/** A stable, comparable view of a completion list. */
const fingerprint = (labels) => [...new Set(labels)].sort();

// clangd decorates some labels with a leading bullet and varies which builtins it volunteers between a cold
// and a warm index. Neither is the allowed set, so strip the decoration and drop `_`-led builtins.
const qpiSurface = (labels) => fingerprint(labels.map((label) => label.replace(/^[^A-Za-z_]+/, "")).filter((label) => !label.startsWith("_")));

const diff = (a, b) => ({
    lost: a.filter((label) => !b.includes(label)),
    gained: b.filter((label) => !a.includes(label)),
});

suite("live — several contracts open at once", function () {
    this.timeout(240000);

    suiteSetup(async () => {
        await open(METER);
        await clangdRunning({ timeout: 90000 });
    });

    // The measurement: the same receiver in the same file, once with its own contract last regenerated
    // and once with a sibling's. Any difference is the global leaking into a file it does not describe.
    test("a member list does not change because another contract was opened", async () => {
        const meter = await open(METER);
        const first = await resolvedMemberLabels(meter, "locals.scratch.tick", "locals.scratch.");
        assert.ok(first.settled, `baseline must resolve first, got [${first.labels.slice(0, 8).join(", ")}]`);
        const own = fingerprint(first.labels);
        console.log(`    Meter last regenerated -> ${own.length} items: ${own.join(", ")}`);

        // Opening Feed regenerates and repoints the global. Returning to Meter fires no open event.
        await open(FEED);
        await sleep(1500);
        await open(METER);
        const second = await resolvedMemberLabels(meter, "locals.scratch.tick", "locals.scratch.");
        const after = fingerprint(second.labels);
        console.log(`    Feed last regenerated  -> ${after.length} items: ${after.join(", ")}`);

        const { lost, gained } = diff(own, after);
        if (lost.length || gained.length) console.log(`      lost: [${lost.join(", ")}]  gained: [${gained.join(", ")}]`);
        assert.deepStrictEqual({ lost, gained }, { lost: [], gained: [] }, "the active contract decides its own member list");
    });

    // The identifier tier is the one the allow-set gates. A receiver deep in an expression answers with one or
    // two items; a bare `B` at type position answers with tens of QPI names, which is where a lost entry shows.
    test("an identifier list does not change because another contract was opened", async () => {
        const meter = await open(METER);
        const marker = "        BitArray<8> flags;";
        const upto = "        B";

        // clangd volunteers the odd system symbol inconsistently, and that variance is its index rather than the
        // allowed set — so two readings in the *same* state measure it and bound the cross-state comparison.
        const first = qpiSurface((await stableLabels(meter, marker, upto)).labels);
        const second = qpiSurface((await stableLabels(meter, marker, upto)).labels);
        const stable = first.filter((name) => second.includes(name));
        const everSeen = new Set([...first, ...second]);
        console.log(`    Meter last regenerated -> ${first.length}/${second.length} names, ${stable.length} stable across two readings`);
        assert.ok(stable.length > 20, `the probe must be able to see a difference; only ${stable.length} stable names`);

        await open(FEED);
        await sleep(1500);
        await open(METER);
        const after = qpiSurface((await stableLabels(meter, marker, upto)).labels);
        console.log(`    Feed last regenerated  -> ${after.length} names`);

        const lost = stable.filter((name) => !after.includes(name));
        const gained = after.filter((name) => !everSeen.has(name));
        console.log(`      lost: [${lost.slice(0, 12).join(", ")}]  gained: [${gained.slice(0, 12).join(", ")}]`);

        // The allowed set is asserted exactly in completion-filter.test.ts; through clangd the same question also
        // measures its index, so counts are printed for drift and only a sibling's own names are asserted on.
        const foreign = gained.filter((label) => /^(Reading|Poll|Bump|Meter|Sample)/.test(label));
        assert.deepStrictEqual(foreign, [], `a sibling's own names must not appear: [${gained.join(", ")}]`);
    });

    // The reverse direction, which the document-identifier fallback cannot rescue: completing in Feed
    // while Meter's prefix is the live one. Meter's own types are not Feed's to offer.
    test("a sibling's types are not offered in a contract that cannot reach them", async () => {
        await open(METER);
        await sleep(1000);
        const feed = await open(FEED);
        await sleep(1500);
        // Re-point the global at Meter without re-opening Feed afterwards.
        await open(METER);
        await sleep(1500);

        const labels = qpiSurface(
            (await stableLabels(feed, "output.sample = state.get().recent.get(input.index);", "output.sample = state.get().rec", { minimum: 1 })).labels,
        );
        const foreign = labels.filter((label) => /^(Reading|Poll|Bump|Meter)/.test(label));
        console.log(`    Feed with Meter's prefix live -> ${labels.length} items`);
        console.log(`      Meter-only names offered: [${foreign.join(", ") || "none"}]`);
        assert.deepStrictEqual(foreign, [], "Feed does not call Meter, so Meter's names are not its surface");
    });

    // Completion is expected warm and fast; the existing suite budgets 500 ms on one small file. With
    // several contracts open the allow-set walk runs against whichever prefix is live.
    test("completion stays inside its budget with several contracts open", async () => {
        await open(FEED);
        const meter = await open(METER);
        await clangdRunning({ timeout: 90000 });
        await completionLabels(meter, "locals.scratch.tick", "locals.scratch.");

        const timings = [];
        for (let i = 0; i < 5; i++) {
            const started = Date.now();
            await completionLabels(meter, "locals.scratch.tick", "locals.scratch.");
            timings.push(Date.now() - started);
        }
        const worst = Math.max(...timings);
        console.log(`    warm completion with 2 contracts open -> ${timings.join(", ")} ms (worst ${worst})`);
        assert.ok(worst < 500, `warm completion should stay under 500 ms, worst was ${worst} ms`);
    });

    // a contract opened for the first time makes the extension restart clangd, and a clangd with no ast yet answers from the file's words and its index.
    test("a member list stays the receiver's members while clangd restarts for a new contract", async () => {
        const feed = await open(FEED);
        const line = "output.sample = state.get().recent.get(input.index);";
        const warm = await resolvedMemberLabels(feed, line, "output.");
        assert.ok(warm.settled, `baseline must resolve first, got [${warm.labels.slice(0, 8).join(", ")}]`);

        const added = `contracts/Gate${Date.now() % 100000}.h`;
        const name = added.slice("contracts/".length, -".h".length);
        fs.writeFileSync(wsUri(added).fsPath, feed.getText().replace(/\bFeed2\b/g, `${name}2`).replace(/\bFeed\b/g, name));
        const before = clangdClient();
        const foreign = [];
        let restartedAt = 0;
        try {
            await open(added);
            const deadline = Date.now() + 45000;
            while (Date.now() < deadline && (!restartedAt || Date.now() < restartedAt + 6000)) {
                if (!restartedAt && clangdClient() !== before) restartedAt = Date.now();
                const items = await completionItems(feed, line, "output.");
                // with no client up the editor offers the file's words itself, every one a text item, and the extension is not asked.
                const editorWords = items.every((item) => item.kind === vscode.CompletionItemKind.Text);
                if (!editorWords) foreign.push(...items.map(labelOf).filter((label) => !warm.labels.includes(label)));
                await sleep(30);
            }
        } finally {
            fs.rmSync(wsUri(added).fsPath, { force: true });
        }
        assert.ok(restartedAt, "opening a contract for the first time should restart clangd");
        assert.deepStrictEqual([...new Set(foreign)].slice(0, 8), [], "only the receiver's members may be offered");
    });
});
