const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readUploadItems } = require("./webclient-drop.js");
const file = name => ({ name, isFile: true, file: ok => ok({ name }) });
const folder = (name, ...batches) => ({
  name, isDirectory: true,
  createReader() {
    let batch = 0;
    return { readEntries: ok => ok(batches[batch++] || []) };
  }
});
const drop = (...entries) => ({
  items: entries.map(entry => ({ kind: "file", webkitGetAsEntry: () => entry }))
});
test("reads every batch, nested files and empty folders", async () => {
  const batch = Array.from({ length: 100 }, (_, i) => file(String(i)));
  const { files, emptyFolders } = await readUploadItems(
    drop(folder("Photos", batch, [folder("More", [file("1")]), folder("Empty")]))
  );
  assert.equal(files.length, 101);
  assert.equal(files.at(-1).path, "Photos/More/1");
  assert.deepEqual(emptyFolders, ["Photos/Empty"]);
});
test("captures clipboard files during the event and ignores strings", async () => {
  const source = drop(folder("Folder", [file("leaf")]));
  let available = true;
  source.items.push({ kind: "string" }, { kind: "file", getAsFile: () => available && { name: "one" } });
  const pending = readUploadItems(source);
  available = false;
  assert.deepEqual((await pending).files.map(f => f.path), ["one", "Folder/leaf"]);
});
test("keeps relative paths from a directory picker", async () => {
  const files = ["Top/a", "Top/Sub/a"].map(webkitRelativePath => ({ name: "a", webkitRelativePath }));
  assert.deepEqual((await readUploadItems({ files })).files.map(f => f.path), ["Top/a", "Top/Sub/a"]);
});
test("refuses unsafe components, missing items and collisions before submission", async () => {
  for (const name of [".", "..", "", "A/B", "a\\b", "a\n"]) {
    await assert.rejects(readUploadItems(drop(folder(name, [file("x")]))));
  }
  await assert.rejects(readUploadItems(drop(file("e\u0301"), file("É"))), /same name/);
  await assert.rejects(readUploadItems(drop(file("Item"), folder("item"))), /same name/);
  await assert.rejects(readUploadItems(drop(file("x")), { existing: [{ file: { name: "X" }, path: "X" }] }));
  await assert.rejects(readUploadItems({items: [{kind: "file", getAsFile: () => null}]}));
  await assert.rejects(readUploadItems({files: [{ name: "a", webkitRelativePath: "Top/../a" }]}));
});
test("stops on cancellation or an unreadable subfolder", async () => {
  const controller = new AbortController();
  const pending = readUploadItems(drop(folder("Top", [file("first")], [file("last")])), {signal: controller.signal});
  controller.abort();
  await assert.rejects(pending, {name: "AbortError"});
  const broken = folder("No access");
  broken.createReader = () => ({ readEntries: (_, fail) => fail(new Error("unreadable")) });
  await assert.rejects(readUploadItems(drop(file("first"), broken)), /unreadable/);
});
