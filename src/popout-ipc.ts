import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

export const PopoutHostSchema = Schema.Struct({
  serverID: Schema.String,
  directory: Schema.String,
})

export const PopoutIpc = Ipc.define({
  id: "kanban.popout",
  methods: {
    open: {
      input: PopoutHostSchema,
      output: Schema.Boolean,
    },
  },
  events: {
    openSession: Schema.Struct({
      serverID: Schema.String,
      sessionID: Schema.String,
    }),
  },
})
