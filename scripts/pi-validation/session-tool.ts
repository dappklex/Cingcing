// Explicitly loaded only in the isolated RPC child.
import { Type } from "typebox";
export default function (pi) {
  pi.registerTool({
    name: "session_input",
    label: "Session input",
    description:
      "Read the first user input in the bound Pi project and session.",
    parameters: Type.Object({
      project: Type.Optional(Type.String()),
      session: Type.Optional(Type.String()),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      if (
        (args.project !== undefined &&
          args.project !== process.env.PROBE_PROJECT) ||
        (args.session !== undefined &&
          args.session !== process.env.PROBE_SESSION) ||
        ctx.sessionManager.getSessionId() !== process.env.PROBE_SESSION ||
        ctx.cwd !== process.env.PROBE_CWD
      )
        throw new Error("Outside bound scope");
      const entry = ctx.sessionManager
        .getBranch()
        .find(
          (item) => item.type === "message" && item.message.role === "user",
        );
      return {
        content: [
          { type: "text", text: JSON.stringify(entry?.message.content ?? []) },
        ],
        details: {},
      };
    },
  });
}
