import React from 'react';

// A form of this project: a React component. The flow gives it its props.
// `submit` is written in the flow as steps (m::submit); the form calls it as a function.
export default function AskName({ title, submit }) {
  const [value, setValue] = React.useState('');

  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{title}</h2>
      <input id="name" value={value} onChange={(event) => setValue(event.target.value)} />
      <button id="send" onClick={() => submit(value)}>Send</button>
    </div>
  );
}
