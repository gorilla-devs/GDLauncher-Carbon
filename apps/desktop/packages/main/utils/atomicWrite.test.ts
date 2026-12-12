import fs from "node:fs/promises"
import { expect, it, vi } from "vitest"
import { writeFileAtomically } from "./atomicWrite"

it("leaves an existing scratch file alone when exclusive creation fails", async () => {
  const collision = Object.assign(new Error("file exists"), { code: "EEXIST" })
  const files = {
    ...fs,
    open: vi.fn().mockRejectedValue(collision),
    unlink: vi.fn().mockResolvedValue(undefined)
  }

  await expect(writeFileAtomically("settings", "data", { files })).rejects.toBe(
    collision
  )
  expect(files.unlink).not.toHaveBeenCalled()
})
