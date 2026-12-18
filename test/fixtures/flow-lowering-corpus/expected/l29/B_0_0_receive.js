// BLOCK: /main/w

import Message from "../../core/message.js";

// NEXT : /main/o
import { default as B_0_1_output } from "./B_0_1_output.js";

export default function Block(context) {
  if (this.constructor !== Block) throw Error(Message.USE_CONSTRUCTOR);

  this.context = context;

  const { engine, flow, caller, error } = context || {};

  const _this = this;

  this.run = function () {
    const args = Array.from(arguments);
    const input = arguments[0];

    return new Promise((resolve, reject) => {
      (async () => {
        try {
          const v = flow.get();

          const m = null;

          const form = null;

          const c = {
            caller,
            resolve,
            reject,
            args,
            get form() {
              return form || caller?.form;
            },

            get module() {
              return m || caller?.module;
            },

            get for() {
              // Proxy pattern for nested loop variable resolution with closure semantics
              // Inner loops shadow outer loops, but parent scope is accessible via fallback
              return caller?.for || {};
            },
          };

          if (engine?.signal?.aborted)
            throw Object.assign(new Error("The run was stopped."), {
              code: "RUN_STOPPED",
            });

          engine?.step?.("/main/w");

          const wait = engine?.wait;
          if (typeof wait !== "function")
            throw new Error(
              "receive: step w of the flow main waits for a message, and this host keeps no runs (engine.wait is not there): the flow runs where runs are kept, as in an Atom.",
            );

          const asked = {};

          const names = ["paid", "cancel"];
          if (names !== undefined && names !== null) asked.for = names;

          let until = v.deadline;
          if (until instanceof Date) {
            if (Number.isNaN(until.getTime()))
              throw new TypeError(
                "receive: until of step w is a Date that is not a time (Invalid Date).",
              );
            until = until.toISOString();
          } else if (
            until !== undefined &&
            until !== null &&
            (typeof until !== "string" ||
              Number.isNaN(Date.parse(until)) ||
              new Date(until).toISOString() !== until)
          )
            throw new TypeError(
              "receive: until of step w is a Date, or a time as toISOString writes it (2026-12-14T12:00:00.000Z), not " +
                JSON.stringify(until) +
                ".",
            );
          if (until !== undefined && until !== null) asked.until = until;

          asked.keep = flow.keepAt("/main/w");

          resolve({ type: "return", value: wait(asked) });
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "27aec9a4-cab0-a498-d921-da43db792e51";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/w";
