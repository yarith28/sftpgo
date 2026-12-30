# File and folder selection for a WebClient overlay

[webclient-drop.js](webclient-drop.js) is an optional browser helper. Bundle it in the WebClient script that owns the upload review dialog. It does not register event handlers or change the default WebClient.

Call `readUploadItems` inside a drop or paste handler while the browser still makes the data available. For a directory picker pass `{ files: input.files }`. Supply a list of existing `{file, path}` pairs to check for collisions with files already in the queue.

```js
const controller = new AbortController();
const result = await readUploadItems(event.dataTransfer, {
  signal: controller.signal,
  existing: queue.files.map(file => ({ file, path: file.fullPath || file.name }))
});
```

The result contains `files` and `emptyFolders`. Each file has its relative path. For the standard WebClient Dropzone uploader, set `file.fullPath` to that path for nested files before adding the file to the review queue. The file uploader creates parent directories for files. Warn about skipped empty folders before confirmation. Some directory pickers expose only files, so directories without files can be absent from the selection.

Keep the destination fixed during selection. Cancel the controller if the dialog closes or navigation changes. Handle rejection without queueing a partial batch, show the result to the user, and wait for explicit confirmation. Authentication, path permissions, server-side conflict handling and the upload itself stay with the caller.

Run `node --test video-streaming/check-drop.cjs` from the repository root. These tests use generated directory entries and require no server.
