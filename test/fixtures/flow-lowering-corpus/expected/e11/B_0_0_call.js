// BLOCK: /main/c

import Message from "../../core/message.js";

// LIBRARY: helper

import { default as LIBRARY } from "../../../../../src/helper.js";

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

          engine?.step?.("/main/c");

          const lib = LIBRARY;

          const callLib = lib;

          const callArgs = { y: 1, x: v.x, z: v.z };

          const result = Array.isArray(callArgs)
            ? await callLib.apply(_this, callArgs)
            : await callLib(callArgs);

          resolve();
        } catch (error) {
          reject(error);
        }
      })();
    });
  };

  Object.freeze(this);
}

Block.TypeId = "310dbbe0-2e61-ce3a-47ba-5e46a96e4aba";
Block.ParentTypeId = "71a71d19-189d-44ee-ef8c-36d80e4db197";
Block.IndexKey = "/main/c";
