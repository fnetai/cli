import React from 'react';
import Layout from '@fnet/react-layout-asya';
import { Mount } from '@fnet/react-app';

// A form with several pieces of flow side by side. Each pane has a name, a title and a
// piece of the flow (m::flow in the flow file), and Mount gives each a screen of its own:
// the panes go their own way, in any order. A pane whose piece returned says so. When all
// have returned, the form answers with what each returned, under the name of its pane.
export default function Panes({ title, description, panes = [], actionAnswer, form }) {
  const [answers, setAnswers] = React.useState({});
  const sent = React.useRef(false);

  React.useEffect(() => {
    if (sent.current || panes.length === 0) return;
    if (!panes.every((pane) => pane.name in answers)) return;
    sent.current = true;
    actionAnswer(answers);
  }, [answers]);

  return (
    <Layout title={title} description={description} form={form}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(16rem, 1fr))', gap: '2rem', alignItems: 'start' }}>
        {panes.map((pane) => (
          <section key={pane.name} data-pane={pane.name}>
            <p className="asya-label">{pane.title}</p>
            {pane.name in answers
              ? <p>{pane.done || 'Done.'}</p>
              : <Mount flow={pane.flow} onDone={(value) => setAnswers((known) => ({ ...known, [pane.name]: value }))} />}
          </section>
        ))}
      </div>
    </Layout>
  );
}
