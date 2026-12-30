// Read metadata, not file contents. Call synchronously from the drop, paste
// or input change handler, before the browser clears the transfer store.
async function readUploadItems(source, { signal, existing = [] } = {}) {
  const stopped = () => {
    if (signal?.aborted) throw new DOMException("Selection canceled", "AbortError");
  };
  stopped();
  const files = [], emptyFolders = [];
  const seen = new Map();
  const fold = name => name.normalize("NFC").toLowerCase();
  const validate = name => {
    if (!name || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name))
      throw new Error("Choose files with valid names.");
  };
  function reserve(path, folder, implicit = false) {
    const key = fold(path);
    const previous = seen.get(key);
    if (previous) {
      if (implicit && previous.folder && previous.path === path) return;
      throw new Error("Some items have the same name. Rename them before uploading.");
    }
    seen.set(key, { path, folder });
  }
  function add(file, path) {
    if (!file || !path || typeof path !== "string") throw new Error("A file is unavailable.");
    const parts = path.split("/");
    parts.forEach(validate);
    if (parts.pop() !== file.name) throw new Error("A file changed while preparing the upload.");
    let parent = "";
    for (const name of parts) {
      parent += (parent ? "/" : "") + name;
      reserve(parent, true, true);
    }
    reserve(path, false);
    files.push({ file, path });
  }
  for (const item of existing) add(item.file, item.path);
  files.length = 0;

  // Snapshot every top-level item before the first await. An unavailable
  // item must fail the batch instead of silently omitting one of its files.
  const transfer = Array.from(source.items || []).filter(i => i.kind === "file");
  const direct = Array.from(source.files || []);
  const roots = transfer.map(item => {
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) return entry;
    const file = item.getAsFile?.();
    if (file) return { direct: file };
    if (entry?.isFile) return entry;
    throw new Error("The browser could not read a selected item.");
  });
  if (!transfer.length) {
    for (const file of direct) add(file, file.webkitRelativePath || file.name);
  } else if (direct.length > roots.length) {
    throw new Error("The browser could not read the entire selection.");
  }

  const waiting = roots.map(entry => ({ entry, parent: "" }));
  for (let index = 0; index < waiting.length; index++) {
    stopped();
    const { entry, parent } = waiting[index];
    if (entry.direct) {
      add(entry.direct, entry.direct.name);
      continue;
    }
    validate(entry.name);
    const path = parent + entry.name;
    if (entry.isDirectory) {
      reserve(path, true);
      const reader = entry.createReader();
      let empty = true;
      // Chromium can split a single directory into multiple batches.
      for (;;) {
        stopped();
        const children = await new Promise((ok, fail) => reader.readEntries(ok, fail));
        if (!children.length) break;
        empty = false;
        for (const child of children) waiting.push({ entry: child, parent: path + "/" });
      }
      if (empty) emptyFolders.push(path);
    } else if (entry.isFile) {
      const file = await new Promise((ok, fail) => entry.file(ok, fail));
      add(file, path);
    } else throw new Error("The browser could not read a selected item.");
  }
  stopped();
  return { files, emptyFolders };
}

if (typeof module !== "undefined" && module.exports) module.exports = { readUploadItems };
