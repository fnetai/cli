import React from 'react';

// A form of this project that gives its answer in one call: actionAnswer(value) says the
// form is done and that this is what was answered. The flow reads it as the result of the step.
export default function AskAnswer({ title, actionAnswer, actionClick }) {
  const [value, setValue] = React.useState('');

  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{title}</h2>
      <input id="name" value={value} onChange={(event) => setValue(event.target.value)} />
      <button onClick={() => actionAnswer(value)}>Send</button>
      <button onClick={() => actionClick()}>Skip</button>
    </div>
  );
}
