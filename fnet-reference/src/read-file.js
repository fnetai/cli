// The text of a file a person chose in a form (the `file` of the answer of @fnet/form-file).
// A step that sends the file to a server stands in the same place and gets the same thing.
export default async function readFile({ file }) {
  return await file.text();
}
