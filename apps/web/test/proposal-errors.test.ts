import { describe, expect, test } from "bun:test";
import { problemMessage } from "../src/api/client.ts";

describe("problem responses", () => {
  test("prefers the server detail and preserves a machine-readable code", () => {
    expect(
      problemMessage(503, "Service Unavailable", {
        title: "Unavailable",
        detail: "No agent host.",
        code: "no_agent_host",
      }),
    ).toEqual({
      message: "No agent host.",
      code: "no_agent_host",
    });
  });

  test("falls back to the title, then an HTTP-specific message", () => {
    expect(problemMessage(400, "Bad Request", { title: "Invalid request" }).message).toBe("Invalid request");
    expect(problemMessage(404, "Not Found", null).message).toBe("Not found.");
  });
});
