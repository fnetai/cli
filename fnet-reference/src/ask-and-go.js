import React from 'react';

// A form that hands its value to the flow and then says it is done.
// `keep` is written in the flow as steps (m::keep). `actionClick` comes with every form:
// it lets the step go on.
export default function AskAndGo({ title, keep, actionClick }) {
  const [value, setValue] = React.useState('');

  const send = async () => {
    await keep(value);
    actionClick();
  };

  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{title}</h2>
      <input id="name" value={value} onChange={(event) => setValue(event.target.value)} />
      <button id="send" onClick={send}>Send</button>
    </div>
  );
}
