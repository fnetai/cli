// BLOCK: /main/r

import Message from "../../core/message.js";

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

          engine?.step?.("/main/r");

          const raise = { name: "E", code: v.code, message: "fail v::why" };

          const raised = new Error(raise?.message || raise || "Unknown error");

          const says = raise;

          if (says !== null && typeof says === "object") {
            if (typeof says.name === "string" && says.name)
              raised.name = says.name;
            if (
              (typeof says.code === "string" ||
                typeof says.code === "number") &&
              says.code !== "RUN_STOPPED"
            )
              raised.code = says.code;
            if (typeof says.status === "number") raised.status = says.status;
          }
          reject(raised);

          console.log(v.why);
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "a24575d7-de05-6446-a582-cb841cf3dea1";
Block.ParentTypeId = "f7c52b59-ff2a-8f45-b60a-4ee53e5d1e77";
Block.IndexKey = "/main/r";
