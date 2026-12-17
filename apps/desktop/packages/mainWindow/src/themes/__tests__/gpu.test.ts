import { describe, it, expect } from "vitest"
import { isSoftwareRenderer } from "../gpu"

describe("software rendering", () => {
  // Names as Electron's WebGL reports them.
  it.each([
    [null, true],
    [
      "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
      true
    ],
    ["ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL 4.5)", true],
    ["ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11)", true],
    [
      "ANGLE (NVIDIA, Vulkan 1.4.318 (NVIDIA NVIDIA GeForce RTX 2080 (NVK TU104) (0x00001E87)), NVK)",
      false
    ],
    [
      "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
      false
    ],
    [
      "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
      false
    ]
  ])("%s is software: %s", (renderer, expected) => {
    expect(isSoftwareRenderer(renderer)).toBe(expected)
  })
})
