import React from 'react';
import Layout from '@fnet/react-layout-asya';
import { Mount } from '@fnet/react-app';

// A form that keeps its place: a title and a few words, and inside it a piece of the flow.
// `questions` is that piece, written in the flow as m::questions; Mount shows its form
// steps here, one after another, and when it returns, its answer is the answer of this form.
export default function Shell({ title, description, questions, actionAnswer, form }) {
  return (
    <Layout title={title} description={description} form={form}>
      <Mount flow={questions} onDone={actionAnswer} />
    </Layout>
  );
}
