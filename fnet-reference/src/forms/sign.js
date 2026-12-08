import React from 'react';

// Several forms in one module: a form step names the module with from: (or import:) and
// the form in it with form:, as a call step names a function in a module.

export function AskEmail({ title, actionAnswer }) {
  const [value, setValue] = React.useState('');
  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{title}</h2>
      <input id="email" value={value} onChange={(event) => setValue(event.target.value)} />
      <button onClick={() => actionAnswer(value)}>Continue</button>
    </div>
  );
}

export function Welcome({ title, email, actionClick }) {
  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{title}</h2>
      <p>{email}</p>
      <button onClick={() => actionClick()}>Done</button>
    </div>
  );
}
