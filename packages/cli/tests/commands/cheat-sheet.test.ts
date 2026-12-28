import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContractWithTypeScript } from "@qinit/build";
import { CONTRACT } from "../../src/commands/misc/cheat";
import { CORE_PATH, HAS_CORE } from "../../../../test-utils/paths";
import { TEST_SLOT_LAYOUT } from "../../../../test-utils/slot-layout";

// the sheet is only ever printed, so nothing else notices when its contract stops compiling
test.skipIf(!HAS_CORE)(
    "the contract on the cheat sheet builds as printed",
    async () => {
        const directory = mkdtempSync(join(tmpdir(), "qinit-cheat-"));

        try {
            const build = await buildContractWithTypeScript({
                contractName: "Cheat",
                slot: TEST_SLOT_LAYOUT.slotBase,
                source: CONTRACT.join("\n"),
                corePath: CORE_PATH,
                outDir: directory,
            });

            expect(build.stderr ?? "").toBe("");
            expect(build.ok).toBe(true);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    },
    60_000,
);
