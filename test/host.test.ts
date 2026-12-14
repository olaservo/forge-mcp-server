import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { draftRules } from "../src/draft-rules.js";
import { DRAFT_VARIANTS, TABLE_VARIANTS } from "../src/host.js";
import { fakeHost } from "./helpers.js";

const settings = { port: 36750, seats: 2, limited: true, games: 1 };

describe("LobbyHost", () => {
  it("starts the bridge jar's MatchHost and answers once it listens", async () => {
    const { host, spawned } = fakeHost();
    expect(host.state()).toEqual({ running: false, addresses: ["192.0.2.10"] });
    const state = await host.start(settings);
    expect(state).toEqual({ running: true, ...settings, addresses: ["192.0.2.10"] });
    const args = spawned[0];
    expect(args.slice(args.indexOf("-cp") + 1)).toEqual([`bridge.jar${delimiter}forge.jar`, "forge.agent.MatchHost", "--port", "36750", "--seats", "2", "--limited", "--exit-with-parent"]);
  });

  it("answers the running host for the same settings and refuses others", async () => {
    const { host, spawned } = fakeHost();
    await host.start(settings);
    expect((await host.start(settings)).running).toBe(true);
    expect(spawned).toHaveLength(1);
    await expect(host.start({ ...settings, port: 36751 })).rejects.toThrow("Already hosting on port 36750");
  });

  it("stops the process and can host again", async () => {
    const { host, spawned, killed } = fakeHost();
    await host.start(settings);
    expect(host.stop()).toEqual({ running: false, addresses: ["192.0.2.10"] });
    expect(killed).toEqual([1]);
    await host.start({ ...settings, limited: false });
    expect(spawned[1]).not.toContain("--limited");
  });

  it("passes the games per match and takes the host's word for them", async () => {
    const { host, spawned } = fakeHost("MATCH_HOST_READY port=36750 games=3\n");
    const state = await host.start({ ...settings, games: 3 });
    expect(state).toMatchObject({ running: true, games: 3 });
    const args = spawned[0];
    expect(args.slice(args.indexOf("--seats"))).toEqual(["--seats", "2", "--games", "3", "--limited", "--exit-with-parent"]);
    await expect(host.start(settings)).rejects.toThrow("Already hosting on port 36750");
  });

  it("reads a ready line that ends as Java ends a line on Windows", async () => {
    const { host } = fakeHost("MATCH_HOST_READY port=36750 games=3\r\n");
    expect(await host.start({ ...settings, games: 3 })).toMatchObject({ running: true, games: 3 });
  });

  it("reads the ready line as Java prints it on Windows", async () => {
    const { host } = fakeHost("MATCH_HOST_AI slot=1 name=Henry deck=Rebel's Call\r\nMATCH_HOST_READY port=36750 games=3 ai=1\r\n");
    const state = await host.start({ ...settings, limited: false, games: 3, ai: 1 }, 500);
    expect(state).toMatchObject({ running: true, games: 3, ai: 1, aiSeats: [{ slot: 1, name: "Henry", deck: "Rebel's Call" }] });
  });

  it("refuses a longer match on a bridge jar that ignores the games", async () => {
    const { host, killed } = fakeHost("MATCH_HOST_READY port=36750\n");
    await expect(host.start({ ...settings, games: 3 })).rejects.toThrow("forge_host with games 3 needs forge-agent-bridge 0.1.11 or later");
    expect(killed).toEqual([1]);
    expect(host.state().running).toBe(false);
  });

  it("passes the AI seats and their decks and answers with the host's names for them", async () => {
    const { host, spawned } = fakeHost("MATCH_HOST_AI slot=1 name=Brian deck=Azorius Advance\nMATCH_HOST_AI slot=2 name=Mylene Wipedolt deck=Basri, Devoted Paladin\r\nMATCH_HOST_READY port=36750 games=1 ai=2\n");
    const open = { ...settings, limited: false, seats: 3 };
    const state = await host.start({ ...open, ai: 2, aiDecks: ["res/quest/precons/Azorius Advance.dck"] });
    expect(state).toEqual({
      running: true,
      ...open,
      ai: 2,
      aiSeats: [
        { slot: 1, name: "Brian", deck: "Azorius Advance" },
        { slot: 2, name: "Mylene Wipedolt", deck: "Basri, Devoted Paladin" },
      ],
      addresses: ["192.0.2.10"],
    });
    const args = spawned[0];
    expect(args.slice(args.indexOf("--seats"))).toEqual(["--seats", "3", "--ai", "2", "--ai-deck", "res/quest/precons/Azorius Advance.dck", "--exit-with-parent"]);
    expect((await host.start({ ...open, ai: 2, aiDecks: ["res/quest/precons/Azorius Advance.dck"] })).running).toBe(true);
    await expect(host.start({ ...open, ai: 1 })).rejects.toThrow("Already hosting on port 36750");
    expect(host.stop()).toEqual({ running: false, addresses: ["192.0.2.10"] });
  });

  it("refuses an AI seat on a bridge jar that ignores it", async () => {
    const { host, killed } = fakeHost("MATCH_HOST_READY port=36750 games=1\n");
    await expect(host.start({ ...settings, limited: false, ai: 1 })).rejects.toThrow("forge_host with ai 1 needs forge-agent-bridge 0.1.11 or later");
    expect(killed).toEqual([1]);
    expect(host.state().running).toBe(false);
  });

  it("refuses AI seats it cannot host before it starts anything", async () => {
    const { host, spawned } = fakeHost();
    await expect(host.start({ ...settings, ai: 1 })).rejects.toThrow("no AI seats in a Limited lobby");
    await expect(host.start({ ...settings, limited: false, ai: 2 })).rejects.toThrow("takes at most 1 AI seats");
    await expect(host.start({ ...settings, limited: false, ai: 1, aiDecks: ["a.dck", "b.dck"] })).rejects.toThrow("given 2 AI decks for 1 AI seats");
    expect(spawned).toHaveLength(0);
    expect(host.state().running).toBe(false);
  });

  it("passes a draft with its product and answers with the event as the host set it up", async () => {
    const { host, spawned } = fakeHost("MATCH_HOST_EVENT format=draft id=b90bbaf1 pod=8 timer=60 product=Custom Cube: Best of Innistrad\r\nMATCH_HOST_READY port=36750 games=1 event=draft\r\n");
    const event = { format: "draft" as const, cube: "Best of Innistrad", timer: 60 };
    const state = await host.start({ ...settings, limited: false, seats: 4, event });
    expect(state).toEqual({
      running: true,
      ...settings,
      seats: 4,
      event: { format: "draft", id: "b90bbaf1", pod: 8, timer: 60, product: "Custom Cube: Best of Innistrad" },
      addresses: ["192.0.2.10"],
    });
    const args = spawned[0];
    expect(args.slice(args.indexOf("--seats"))).toEqual(["--seats", "4", "--draft", "--cube", "Best of Innistrad", "--timer", "60", "--exit-with-parent"]);
    expect((await host.start({ ...settings, limited: false, seats: 4, event })).running).toBe(true);
    await expect(host.start({ ...settings, seats: 4, event: { ...event, timer: 90 } })).rejects.toThrow("Already hosting on port 36750");
    await expect(host.start({ ...settings, seats: 4 })).rejects.toThrow("Already hosting on port 36750");
    expect(host.stop()).toEqual({ running: false, addresses: ["192.0.2.10"] });
  });

  it("has the rules of every two-player draft in the drafter skill", () => {
    for (const variant of DRAFT_VARIANTS) {
      const rules = draftRules(variant);
      expect(rules, variant).toMatch(/^\S.{80,600}\.$/);
      expect(rules, variant).not.toMatch(/[#\n]|What to think about/);
    }
  });

  it("passes a two-player draft and refuses one it cannot host", async () => {
    const line = "MATCH_HOST_EVENT format=draft id=3a099b0f pod=2 timer=0 variant=glimpse product=Two-player draft, Glimpse: Best of Innistrad\r\nMATCH_HOST_READY port=36750 games=1 event=draft\r\n";
    const { host, spawned } = fakeHost(line);
    const event = { format: "draft" as const, cube: "Best of Innistrad", variant: "glimpse" as const };
    const state = await host.start({ ...settings, limited: false, event });
    expect(state.event).toEqual({ format: "draft", id: "3a099b0f", pod: 2, timer: 0, variant: "glimpse", product: "Two-player draft, Glimpse: Best of Innistrad" });
    const args = spawned[0];
    expect(args.slice(args.indexOf("--draft"))).toEqual(["--draft", "--cube", "Best of Innistrad", "--variant", "glimpse", "--rules", draftRules("glimpse"), "--exit-with-parent"]);
    host.stop();

    await expect(host.start({ ...settings, seats: 4, event })).rejects.toThrow("takes 2 seats");
    await expect(host.start({ ...settings, event: { ...event, pod: 4 } })).rejects.toThrow("takes 2 seats");
    await expect(host.start({ ...settings, event: { ...event, choose: ["Innistrad"] } })).rejects.toThrow("takes no `choose` with a `variant`");
    for (const variant of DRAFT_VARIANTS) {
      await expect(host.start({ ...settings, event: { ...event, variant, timer: 30 } })).rejects.toThrow("takes no `timer` with a `variant`");
    }
    for (const variant of TABLE_VARIANTS) {
      await expect(host.start({ ...settings, ai: 1, event: { ...event, variant } })).rejects.toThrow("takes no AI seat");
    }
    await expect(host.start({ ...settings, event: { format: "draft", set: "ISD", variant: "glimpse" } })).rejects.toThrow("with a draft from a `cube`");
    await expect(host.start({ ...settings, event: { format: "sealed", cube: "Best of Innistrad", variant: "glimpse" } })).rejects.toThrow("with a draft from a `cube`");
    expect(spawned).toHaveLength(1);

    // A bridge that does not know the option runs a booster draft and names no variant.
    const old = fakeHost("MATCH_HOST_EVENT format=draft id=3a099b0f pod=2 timer=0 product=Custom Cube: Best of Innistrad\nMATCH_HOST_READY port=36750 games=1 event=draft\n");
    await expect(old.host.start({ ...settings, event })).rejects.toThrow("needs a forge-agent-bridge that hosts two-player drafts");
    expect(old.host.state().running).toBe(false);
    // A bridge with no events at all is told the same.
    const older = fakeHost("MATCH_HOST_READY port=36750 games=1\n");
    await expect(older.host.start({ ...settings, event })).rejects.toThrow("needs a forge-agent-bridge that hosts two-player drafts, which is 0.1.12-rc.1 or later");
  });

  it("passes a sealed event with an AI seat and the answers to Forge's choices", async () => {
    const { host, spawned } = fakeHost("MATCH_HOST_AI slot=1 name=Melvin deck=\nMATCH_HOST_EVENT format=sealed id=a3a6443a product=Block / Set: Innistrad (6 ISD)\nMATCH_HOST_READY port=36750 games=1 ai=1 event=sealed\n");
    const state = await host.start({ ...settings, ai: 1, event: { format: "sealed", pool: "block", choose: ["Innistrad", "6 ISD"], grace: 30 } });
    expect(state).toMatchObject({
      limited: true,
      ai: 1,
      aiSeats: [{ slot: 1, name: "Melvin", deck: "" }],
      event: { format: "sealed", id: "a3a6443a", product: "Block / Set: Innistrad (6 ISD)" },
    });
    expect(state.event).not.toHaveProperty("pod");
    const args = spawned[0];
    expect(args.slice(args.indexOf("--seats"))).toEqual(["--seats", "2", "--ai", "1", "--sealed", "--pool", "block", "--choose", "Innistrad", "--choose", "6 ISD", "--grace", "30", "--exit-with-parent"]);
  });

  it("refuses an event it cannot host before it starts anything", async () => {
    const { host, spawned } = fakeHost();
    await expect(host.start({ ...settings, event: { format: "draft" } })).rejects.toThrow("one of `set`, `cube` and `pool`");
    await expect(host.start({ ...settings, event: { format: "draft", set: "ISD", cube: "Best of Innistrad" } })).rejects.toThrow("one of `set`, `cube` and `pool`");
    await expect(host.start({ ...settings, event: { format: "sealed", set: "ISD", pod: 4 } })).rejects.toThrow("A sealed event has no pod");
    await expect(host.start({ ...settings, event: { format: "draft", set: "ISD", choose: ["DKA/DKA/DKA"] } })).rejects.toThrow("no `choose` with `set`");
    await expect(host.start({ ...settings, seats: 4, event: { format: "draft", set: "ISD", pod: 2 } })).rejects.toThrow("pod of 2 cannot seat 4 players");
    await expect(host.start({ ...settings, ai: 1, aiDecks: ["a.dck"], event: { format: "draft", set: "ISD" } })).rejects.toThrow("no AI decks with an event");
    expect(spawned).toHaveLength(0);
    expect(host.state().running).toBe(false);
  });

  it("passes the tables and refuses them on a bridge jar that ignores them", async () => {
    const event = { format: "draft" as const, cube: "Best of Innistrad" };
    const { host, spawned } = fakeHost("MATCH_HOST_EVENT format=draft id=3a099b0f pod=8 timer=0 product=Custom Cube: Best of Innistrad\nMATCH_HOST_READY port=36750 games=1 event=draft tables=4\n");
    expect(await host.start({ ...settings, seats: 8, event, tables: 4 })).toMatchObject({ running: true, seats: 8, tables: 4 });
    const args = spawned[0];
    expect(args.slice(args.indexOf("--draft"))).toEqual(["--draft", "--cube", "Best of Innistrad", "--tables", "4", "--exit-with-parent"]);
    expect((await host.start({ ...settings, seats: 8, event, tables: 4 })).running).toBe(true);
    await expect(host.start({ ...settings, seats: 8, event })).rejects.toThrow("Already hosting on port 36750");
    host.stop();
    await expect(host.start({ ...settings, tables: 1 })).rejects.toThrow("takes `tables` with an `event`");
    expect(spawned).toHaveLength(1);

    const old = fakeHost("MATCH_HOST_READY port=36750 games=1 event=draft\n");
    await expect(old.host.start({ ...settings, seats: 8, event, tables: 4 })).rejects.toThrow("forge_host with tables needs a forge-agent-bridge later than 0.1.12-rc.1");
    expect(old.killed).toEqual([1]);
    expect(old.host.state().running).toBe(false);
  });

  it("refuses an event on a bridge jar that ignores it", async () => {
    const { host, killed } = fakeHost("MATCH_HOST_READY port=36750 games=1\n");
    await expect(host.start({ ...settings, event: { format: "draft", set: "ISD" } })).rejects.toThrow("forge_host with an event needs forge-agent-bridge 0.1.12 or later");
    expect(killed).toEqual([1]);
    expect(host.state().running).toBe(false);
  });

  it("reads the event from the ready line before the watched seat's name", async () => {
    const { host, killed } = fakeHost("MATCH_HOST_READY port=36750 games=1 copilotPort=40123 copilot=Alice event=draft\n", undefined, 1, async () => 40123);
    await expect(host.start({ ...settings, copilot: "Alice event=draft", event: { format: "draft", set: "ISD" } })).rejects.toThrow("forge_host with an event needs forge-agent-bridge 0.1.12 or later");
    expect(killed).toEqual([1]);
  });

  it("says why the host refused the product", async () => {
    const { host } = fakeHost("", '[match-host] loading card database\n[match-host] Forge could not set up the draft. "Best of Inistrad" is not among Forge\'s choices for "Choose Custom Draft". The choices are: Best of Innistrad.\n', 2);
    await expect(host.start({ ...settings, event: { format: "draft", cube: "Best of Inistrad" } })).rejects.toThrow('exited with code 2. Forge could not set up the draft. "Best of Inistrad" is not among Forge\'s choices');
  });

  it("keeps a refusal longer than the rest of the host's log", async () => {
    const choices = Array.from({ length: 12 }, (_, i) => `A cube with a long name, number ${i}, ${"x".repeat(200)}`).join("; ");
    const { host } = fakeHost("", `${"[match-host] loading card database\n".repeat(40)}[match-host] Forge could not set up the draft. The choices are: ${choices}.\n`, 2);
    await expect(host.start({ ...settings, event: { format: "draft", cube: "No such cube" } })).rejects.toThrow(/exited with code 2\. Forge could not set up the draft\. The choices are: A cube.*number 11, x+\.$/);
  });

  it("says when the bridge jar is too old to host", async () => {
    const { host } = fakeHost("", "Error: Could not find or load main class forge.agent.MatchHost\nCaused by: java.lang.ClassNotFoundException: forge.agent.MatchHost\n");
    await expect(host.start(settings)).rejects.toThrow("needs forge-agent-bridge 0.1.7 or later");
    expect(host.state().running).toBe(false);
  });
});
