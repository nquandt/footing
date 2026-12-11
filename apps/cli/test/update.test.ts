import { expect, test } from "bun:test";
import { footingBaseUrl, updateCmd } from "../src/update.ts";

// `footing update` compares with a deployment's open /v1/version and points to its "Install the CLI" page: the CLI
// has no sign-in to a Footing server, so it never downloads by itself.

function run(url: string | undefined, answer: () => Response | Promise<Response>) {
  const lines: string[] = [];
  const asked: string[] = [];
  const code = updateCmd({
    version: "0.4.0",
    ...(url ? { url } : {}),
    out: (l) => lines.push(l),
    fetch: async (u) => {
      asked.push(u);
      return answer();
    },
  });
  return code.then((c) => ({ code: c, text: lines.join("\n"), asked }));
}

test("no address: the version and where to get a new one (exit 2), no request", async () => {
  const r = await run(undefined, () => new Response("{}"));
  expect(r.code).toBe(2);
  expect(r.text).toContain("footing 0.4.0");
  expect(r.text).toContain("/cli");
  expect(r.asked).toEqual([]);
});

test("the same version: 0; a different one: 10 and the install page", async () => {
  const same = await run("https://footing.example.com/home", () => Response.json({ version: "0.4.0", api: 1 }));
  expect(same).toMatchObject({ code: 0, asked: ["https://footing.example.com/v1/version"] });
  const newer = await run("https://footing.example.com", () => Response.json({ version: "0.5.0", api: 1 }));
  expect(newer.code).toBe(10);
  expect(newer.text).toContain("Footing 0.5.0");
  expect(newer.text).toContain("https://footing.example.com/cli");
});

test("no answer or a bad one: 1; a URL that is not https: 2", async () => {
  expect((await run("https://footing.example.com", () => new Response("<html>", { status: 302 }))).code).toBe(1);
  expect(
    (
      await run("https://footing.example.com", () => {
        throw new Error("offline");
      })
    ).text,
  ).toContain("offline");
  expect((await run("http://footing.example.com", () => Response.json({ version: "0.4.0" }))).code).toBe(2);
  expect((await run("not a url", () => Response.json({}))).code).toBe(2);
  expect(footingBaseUrl("http://localhost:8080/x")).toBe("http://localhost:8080");
});
