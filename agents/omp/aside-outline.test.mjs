import assert from "node:assert/strict";
import test from "node:test";
import { outline } from "./aside/outline.ts";

test("split indexes and collapsible findings yield one set of detailed originals", () => {
  const names = ["Aspen", "Birch", "Cypress", "Dogwood", "Elm", "Fir", "Ginkgo"];
  const group = numbers => [
    "| # | Tree |", "|---:|:---|", ...numbers.map(n => `| ${n} | ${names[n - 1]} |`),
    ":::details Field notes", ...numbers.map(n => `### ${n}. **${names[n - 1]}**\n\nSee plot \`${n}\`.`), ":::",
  ].join("\n");
  const text = [group([1, 2, 3]), group([4, 5, 6, 7]), "## Next season", "1. Collect seeds", "2. Label jars"].join("\n\n");
  const items = outline(text);
  assert.deepEqual(items.map(item => item.ordinal), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(items.map(item => item.title), names);
  assert.equal(items[2].body, "### 3. **Cypress**\n\nSee plot `3`.");
  assert.equal(items[6].body, "### 7. **Ginkgo**\n\nSee plot `7`.");
});

test("a procedure, cards and fenced Markdown belong to the enclosing section", () => {
  const fourth = [
    "## 4. Make a print", "1. Ink", "2. Press", "3. Lift", "4. Dry", ":::cards", "### Sample", ":::",
    "````md", "```", "## 5. Not a choice", ":::details", "````", "Mount the **original**.",
  ].join("\r\n");
  const items = outline(["## 1. Draw", "## 2. Transfer", "## 3. Cut", fourth, "## 5. Frame", "## 6. Hang",
    "## Materials", "Paper and wood."].join("\r\n\r\n"));
  assert.deepEqual(items.map(item => item.title), ["Draw", "Transfer", "Cut", "Make a print", "Frame", "Hang"]);
  assert.equal(items[3].body, fourth);
  assert.equal(items[5].body, "## 6. Hang");
});

test("deep sections keep decimal subheadings, not the repeated table", () => {
  const sections = Array.from({ length: 10 }, (_, i) => `## ${i + 1}. Route ${i + 1}\nStart uphill.`);
  sections[2] += "\n\n### 3.1 Wet weather\nTake the path by the lake.";
  const recap = ["## Distances", "| # | Length |", "|---|---|", ...sections.map((_, i) => `| ${i + 1} | ${i + 2} km |`)];
  const items = outline(["Background. ".repeat(2000), ...sections, ...recap].join("\n\n"));
  assert.deepEqual(items.map(item => item.body), sections);
  assert.equal(items[9].ordinal, 10);
});

test("ordered choices keep late entries, nested notes and the original numbering", () => {
  const routes = Array.from({ length: 18 }, (_, i) => `${i + 1}) **Stop ${i + 1}** — Catch the tram.`);
  routes[7] += "\n   1. Walk to the square.\n   2. Turn right.";
  const items = outline(routes.join("\n") + "\n\nWhich stop?");
  assert.deepEqual(items.map(item => item.body), routes);
  assert.deepEqual(items[17], { ordinal: 18, title: "Stop 18", why: "Catch the tram.", body: routes[17] });
  const bold = outline("**3. Dawn**\n\nEarly light.\n\n**7. Dusk**: Late light.");
  assert.equal(bold[0].body, "**3. Dawn**\n\nEarly light.");
  assert.deepEqual(bold.map(item => [item.ordinal, item.title, item.why]), [[3, "Dawn", "Early light."], [7, "Dusk", "Late light."]]);
});

test("table-only choices preserve rows, and names are not assigned invented numbers", () => {
  const row = "| **#8** | `Green` | Near the river |";
  const numbered = outline(`| # | Line | Note |\n|:-:|---|---|\n| 2 | Blue | Fast |\n${row}`);
  assert.deepEqual(numbered[1], { ordinal: 8, title: "Green", why: "Near the river", body: row });
  const table = outline("Line | Note\n---|---\nBlue | Fast\nGreen | Scenic");
  const bullets = outline("- **Blue**: Fast\n- [Green](https://example.org/green) — Scenic");
  for (const choices of [table, bullets]) {
    assert.deepEqual(choices.map(item => [item.ordinal, item.title, item.why]), [[undefined, "Blue", "Fast"], [undefined, "Green", "Scenic"]]);
  }
});

test("restarting an ordinal in a peer group keeps both originals in each format", () => {
  const names = ["Oak", "Pine", "Maple", "Cedar"];
  for (const [prefix, render] of [
    ["", (n, name) => `### ${n}. ${name}\nGrow in shade.`],
    ["", (n, name) => `${n}. ${name}`],
    ["| # | Tree |\n|---|---|\n", (n, name) => `| ${n} | ${name} |`],
  ]) {
    const bodies = names.map((name, i) => render(i % 2 + 1, name));
    const text = `## North\n${prefix}${bodies.slice(0, 2).join("\n")}\n## South\n${prefix}${bodies.slice(2).join("\n")}`;
    const items = outline(text);
    assert.deepEqual(items.map(item => item.ordinal), [1, 2, 1, 2]);
    assert.deepEqual(items.map(item => item.body), bodies);
  }
  assert.deepEqual(outline("- Oak\n- Pine\n\n- Maple\n- Cedar").map(item => item.ordinal), Array(4).fill(undefined));
});

test("partial details replace only their own rows in a complete index", () => {
  const names = ["April", "May", "June", "July", "August", "September", "October"];
  const second = "### 2. May\nPlant out seedlings.\n1. Dig holes\n2. Water well";
  const fifth = "### 5. August\nCheck the soil.";
  for (const [header, rows] of [
    ["| # | Month |\n|---|---|", names.map((name, i) => `| ${i + 1} | ${name} |`)],
    ["## Calendar", names.map((name, i) => `${i + 1}. ${name}`)],
  ]) {
    const items = outline([header, ...rows, fifth, second, "## Recap", header, ...rows].join("\n"));
    assert.deepEqual(items.map(item => item.ordinal), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(items.map(item => item.body), [rows[0], second, rows[2], rows[3], fifth, rows[5], rows[6]]);
  }
});

test("named peers need distinct titles and their own prose, without invented numbers", () => {
  const east = "### East path\nFollow the river.\n#### Crossing\nUse the bridge.";
  const west = "### West path\nClimb the ridge.";
  const items = outline(["# Routes", "## Walks", east, west, "## Appendix", "```md", "### Example", "```"].join("\n"));
  assert.deepEqual(items, [
    { title: "East path", why: "Follow the river.", body: east },
    { title: "West path", why: "Climb the ridge.", body: west },
  ]);
  assert.deepEqual(outline("## Note\nOne.\n## Note\nTwo."), []);
  assert.deepEqual(outline("## Parent\nIntroduction.\n### Child\nDetails."), []);
  assert.deepEqual(outline("## Empty\n## Closing\nDone."), []);
});

test("prose and literal examples have no member choices", () => {
  assert.deepEqual(outline("The answer is 3. Try that first.\n\n~~~md\n1. Left\n2. Right\n~~~\n\n## Summary\nAll done."), []);
});
