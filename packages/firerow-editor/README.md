# firerow-editor

The browser editor that `firerow` serves on a local server, as an alternative to editing the CSV
in a spreadsheet. Not built yet: this package is a placeholder.

- It is a frontend only: a prebuilt bundle that `firerow` serves.
- It never reads or writes CSV, and never talks to Firestore. `firerow` decodes the CSV into typed
  cells, sends them to the editor as JSON, and encodes the edits back into the CSV.
- It is `private` until it ships, so release and publish leave it alone.
