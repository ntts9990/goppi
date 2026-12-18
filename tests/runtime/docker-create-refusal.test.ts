import { describe, expect, it } from "vitest"

import { CapturedStream, NO_OUTPUT } from "../../src/runtime/captured-stream.js"
import type { DockerCliResult } from "../../src/runtime/docker-cli.js"
import {
  classifyDockerCreateRefusal,
  DOCKER_CREATE_REFUSALS,
} from "../../src/runtime/docker-create-refusal.js"

function refused(stderr: string, exitCode = 1): DockerCliResult {
  return { kind: "completed", exitCode, ...NO_OUTPUT, stderr: capture(stderr) }
}

function capture(text: string): CapturedStream {
  return CapturedStream.of(new TextEncoder().encode(text))
}

describe("classifyDockerCreateRefusal (#365)", () => {
  it.each([
    [
      'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /home/user/.goppi/attempts/a/workspace\n',
      "BIND_SOURCE_MISSING",
    ],
    [
      "Error response from daemon: No such image: sha256:1111111111111111111111111111111111111111111111111111111111111111\n",
      "IMAGE_MISSING",
    ],
    [
      'Error response from daemon: Conflict. The container name "/goppi-pi-a" is already in use by container "abc". You have to remove (or rename) that container to be able to reuse that name.\n',
      "NAME_CONFLICT",
    ],
    ["Error response from daemon: network goppi-net-a not found\n", "NETWORK_MISSING"],
    ["Error response from daemon: get goppi-a-sock: no such volume\n", "VOLUME_MISSING"],
    [
      "Cannot connect to the Docker daemon at unix:///run/user/1001/docker.sock. Is the docker daemon running?\n",
      "DAEMON_UNREACHABLE",
    ],
    [
      "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n",
      "DAEMON_UNREACHABLE",
    ],
    [
      "failed to connect to the docker API at unix:///run/user/1001/docker.sock; check if the path is correct and if the daemon is running: dial unix /run/user/1001/docker.sock: connect: no such file or directory\n",
      "DAEMON_UNREACHABLE",
    ],
    [
      "Error response from daemon: failed to create task: open /x: permission denied\n",
      "PERMISSION_DENIED",
    ],
    [
      "Error response from daemon: write /var/lib: no space left on device\n",
      "RESOURCES_EXHAUSTED",
    ],
    ["unknown flag: --pull\n", "REQUEST_INVALID"],
    ["Error response from daemon: temporary create refusal\n", "REFUSED"],
    ["", "REFUSED"],
  ] as const)("classifies %j as %s", (stderr, expected) => {
    expect(classifyDockerCreateRefusal(refused(stderr))).toBe(expected)
  })

  it("classifies a create that ended without a daemon answer by how it ended", () => {
    expect(classifyDockerCreateRefusal({ kind: "timeout", ...NO_OUTPUT })).toBe("TIMEOUT")
    expect(classifyDockerCreateRefusal({ kind: "aborted", ...NO_OUTPUT })).toBe("ABORTED")
    expect(classifyDockerCreateRefusal({ kind: "output_limit", ...NO_OUTPUT })).toBe("OUTPUT_LIMIT")
    expect(classifyDockerCreateRefusal({ kind: "spawn_error", code: "ENOENT", ...NO_OUTPUT })).toBe(
      "CLI_UNAVAILABLE",
    )
    expect(
      classifyDockerCreateRefusal({
        kind: "spawn_error",
        code: "DOCKER_DAEMON_BINDING_MISMATCH",
        ...NO_OUTPUT,
      }),
    ).toBe("DAEMON_CHANGED")
    expect(classifyDockerCreateRefusal({ kind: "completed", exitCode: 0, ...NO_OUTPUT })).toBe(
      "OUTPUT_INVALID",
    )
  })

  it("answers only closed codes in the executor detail grammar", () => {
    for (const refusal of DOCKER_CREATE_REFUSALS)
      expect(`CANDIDATE_CREATE_${refusal}`).toMatch(/^[A-Z][A-Z_]{0,63}$/u)
  })
})
