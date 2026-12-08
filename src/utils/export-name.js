// What a module can export by a name a form step can ask for: an identifier that is not a
// word of the language. (default is the default export, asked for by its own word.)
const RESERVED = new Set((
  'break case catch class const continue debugger default delete do else enum export extends false ' +
  'finally for function if import in instanceof new null return super switch this throw true try ' +
  'typeof var void while with yield let static implements interface package private protected public await'
).split(' '));

export const isExportName = (name) => typeof name === 'string' && /^[A-Za-z_$][\w$]*$/.test(name) && !RESERVED.has(name);
