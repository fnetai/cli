import React from 'react';

// A form that answers with an object: actionAnswer({ first, last }).
export default function AskLast({ first, actionAnswer }) {
  const [last, setLast] = React.useState('');

  return (
    <div style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h2>{`${first}, your last name?`}</h2>
      <input id="last" value={last} onChange={(event) => setLast(event.target.value)} />
      <button onClick={() => actionAnswer({ first, last })}>Send</button>
    </div>
  );
}
