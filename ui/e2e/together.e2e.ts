/**
 * Studio and an assistant on one timeline, with nothing faked: a browser, the
 * engine, and the MCP server Claude starts, each finding the others by itself.
 * The hand-over in both directions is the point -- edit here, edit there,
 * save, and nobody is told "the file changed, reload it".
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PYTHON, REPO } from "./engine";
import { expect, test } from "./fixtures";

test.use({
  engineOptions: { showDir: true },
  allowedFailures: /\/api\/(waveforms|audio)\/synth-128\?|\/api\/desk\//,
});

class Mcp {
  private n = 0;
  private waiting = new Map<number, (r: { result: Record<string, unknown> }) => void>();
  constructor(private proc: ChildProcess) {
    createInterface({ input: proc.stdout! }).on("line", (line) => {
      const m = JSON.parse(line);
      this.waiting.get(m.id)?.(m);
    });
  }
  rpc(method: string, params: object) {
    const id = ++this.n;
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise<{ result: Record<string, unknown> }>((done) => this.waiting.set(id, done));
  }
  async tool(name: string, args: object = {}): Promise<any> {
    const { result } = await this.rpc("tools/call", { name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  }
}

test("an assistant and a person take turns on one timeline, live, and nothing is lost",
  async ({ page, engine }) => {
    const proc = spawn(PYTHON, [join(REPO, "mcp", "klights_mcp.py")], {
      cwd: REPO, stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, KLIGHTS_SHOW_DIR: "", KLIGHTS_RUN_DIR: join(engine.root, "run") } });
    try {
      const mcp = new Mcp(proc);
      await mcp.rpc("initialize", { clientInfo: { name: "claude" } });
      await page.goto(engine.url("studio/track/synth-128"));
      await page.getByRole("button", { name: "Not now" }).click();
      const lanes = page.getByRole("region", { name: "lanes" });
      const clip = (bar: number) => lanes.getByLabel(`fan-drop at bar ${bar}.1`);
      await expect(clip(41)).toBeVisible();
      const file = join(engine.showDir!, "timelines", "synth-128.json");
      const chorus = () => JSON.parse(readFileSync(file, "utf8")).rows
        .flatMap((r: { items?: object[] }) => r.items ?? [])
        .find((i: { id: string }) => i.id === "chorus1");

      // The assistant finds the page, and what is selected on it.
      await clip(41).locator("rect").first().click();
      await expect.poll(async () => (await mcp.tool("studio_status")).pages?.[0]?.selected).toBe("chorus1");

      // The assistant drives: a write to the file is on screen, and not unsaved.
      let got = await mcp.tool("get_timeline", { track: "synth-128" });
      let out = await mcp.tool("edit_timeline", { track: "synth-128", base_rev: got.rev, write: true,
        ops: [{ op: "update_item", id: "chorus1", set: { at: 164, len: 60 } }] });
      expect(out.saved).toBe(true);
      await expect(clip(42)).toBeVisible();
      await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();

      // The person drives: a deleted clip, not saved. The assistant sees it
      // gone, and edits on top of it, unsaved.
      await page.getByRole("status", { name: "changed elsewhere" }).getByRole("button", { name: "OK" }).click();
      const flash = lanes.getByLabel("flash at bar 41.1");
      await flash.locator("path").first().click();
      await page.keyboard.press("Delete");
      await expect(flash).toHaveCount(0);
      await expect.poll(async () => (await mcp.tool("get_timeline", { track: "synth-128" })).unsaved)
        .toBe(true);
      got = await mcp.tool("get_timeline", { track: "synth-128" });
      out = await mcp.tool("edit_timeline", { track: "synth-128", base_rev: got.rev, write: true,
        ops: [{ op: "update_item", id: "chorus1", set: { at: 168, len: 56 } }] });
      expect(out.saved).toBe(false);
      await expect(clip(43)).toBeVisible();
      await expect(page.getByRole("status", { name: "changed elsewhere" })).toContainText("claude (MCP)");
      expect(chorus().at).toBe(164);

      // The person saves both, with the ordinary Save.
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Saved" })).toBeVisible();
      expect(chorus().at).toBe(168);
      expect(JSON.parse(readFileSync(file, "utf8")).rows
        .flatMap((r: { items?: { hit?: string; at: number }[] }) => r.items ?? [])
        .filter((i: { hit?: string; at: number }) => i.hit === "flash" && i.at === 160)).toHaveLength(0);

      // And the assistant can take it from there, and put the page elsewhere.
      await expect.poll(async () => (await mcp.tool("get_timeline", { track: "synth-128" })).rev)
        .toMatch(/^r:/);
      expect((await mcp.tool("studio_ask", { do: "open", view: "routine", ident: "fan-drop" })).ok).toBe(true);
      await expect(page).toHaveURL(/#studio\/routine\/fan-drop$/);
    } finally {
      proc.stdin!.end();
      proc.kill();
    }
  });
