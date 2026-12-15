import { readFile } from "node:fs/promises";
import path from "node:path";
import { POST, GET } from "@/app/api/mcp/route";
import { resolveMcpToken } from "@/lib/mcp/auth";
import { handleAddJob } from "@/lib/mcp/tools/addJob";
import { handleAddQuestion } from "@/lib/mcp/tools/addQuestion";
import { handleSaveMatchResult } from "@/lib/mcp/tools/saveMatchResult";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

vi.mock("@/lib/mcp/auth", () => ({ resolveMcpToken: vi.fn() }));
vi.mock("@/lib/mcp/tools/addJob", () => ({ handleAddJob: vi.fn() }));
vi.mock("@/lib/mcp/tools/saveMatchResult", () => ({
  handleSaveMatchResult: vi.fn(),
}));
vi.mock("@/lib/mcp/tools/addQuestion", () => ({
  handleAddQuestion: vi.fn(),
}));

// Records every response the route produced so tests can inspect the raw
// JSON-RPC body, not just what the client hands back.
const responses: Array<{ status: number; body: string }> = [];

async function connect(extraHeaders: Record<string, string> = {}) {
  const transport = new StreamableHTTPClientTransport(
    new URL("http://localhost:3737/api/mcp"),
    {
      requestInit: {
        headers: { Authorization: "Bearer test-token", ...extraHeaders },
      },
      fetch: async (input, init) => {
        const res = await POST(new Request(input, init));
        responses.push({ status: res.status, body: await res.clone().text() });
        return res;
      },
    },
  );
  const client = new Client({ name: "unit-test-client", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

function lastToolResult(): Record<string, unknown> {
  for (let i = responses.length - 1; i >= 0; i--) {
    const parsed = JSON.parse(responses[i].body);
    if (parsed?.result && "content" in parsed.result) return parsed.result;
  }
  throw new Error("no tools/call result recorded");
}

const questionArgs = {
  question: "What is a closure?",
  answer: "A function together with its captured scope.",
};

describe("MCP route on @modelcontextprotocol/server 2.5.0", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    responses.length = 0;
    process.env.MCP_ENABLED = "true";
    (resolveMcpToken as any).mockResolvedValue({
      ok: true,
      userId: "user-1",
      scopes: ["jobs:write", "questions:write"],
      tokenName: "test token",
    });
  });

  afterEach(() => {
    delete process.env.MCP_ENABLED;
  });

  it("lists the three tools with object input schemas and field descriptions", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    await client.close();

    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_job",
      "add_question",
      "save_match_result",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema).toBeUndefined();
      expect(JSON.stringify(tool.inputSchema)).not.toContain("x-mcp-header");
    }
    const addJob = tools.find((t) => t.name === "add_job")!;
    const props = addJob.inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    expect(props.jobDescription.description).toContain(
      "complete job posting text",
    );
    expect(addJob.description).toContain("Add a job application to JobSync");
  });

  describe("tool results stay text-only (no structuredContent)", () => {
    it("add_question success", async () => {
      (handleAddQuestion as any).mockResolvedValue({
        content: [{ type: "text", text: "Question created" }],
      });
      const client = await connect();
      const result = await client.callTool({
        name: "add_question",
        arguments: questionArgs,
      });
      await client.close();

      expect(result).toEqual({
        content: [{ type: "text", text: "Question created" }],
      });
      expect(lastToolResult()).not.toHaveProperty("structuredContent");
    });

    it("add_job success", async () => {
      (handleAddJob as any).mockResolvedValue({
        content: [{ type: "text", text: "Job created (id: job-1)" }],
      });
      const client = await connect();
      const result = await client.callTool({
        name: "add_job",
        arguments: {
          company: "Example Co",
          jobTitle: "Engineer",
          jobDescription: "Build and maintain the core platform end to end.",
        },
      });
      await client.close();

      expect(result.content).toEqual([
        { type: "text", text: "Job created (id: job-1)" },
      ]);
      expect(result).not.toHaveProperty("structuredContent");
    });

    it("save_match_result success", async () => {
      (handleSaveMatchResult as any).mockResolvedValue({
        content: [{ type: "text", text: "Match saved for job job-1" }],
      });
      const client = await connect();
      const result = await client.callTool({
        name: "save_match_result",
        arguments: {
          jobId: "job-1",
          matchText: "SCORES: match=70 recommendation=good\n## Overall Fit",
        },
      });
      await client.close();

      expect(result.content).toEqual([
        { type: "text", text: "Match saved for job job-1" },
      ]);
      expect(result).not.toHaveProperty("structuredContent");
    });

    it.each([
      ["add_job", "jobs:write", () => handleAddJob],
      ["add_question", "questions:write", () => handleAddQuestion],
      ["save_match_result", "jobs:write", () => handleSaveMatchResult],
    ] as const)(
      "insufficient scope on %s",
      async (name, scope, handler) => {
        (resolveMcpToken as any).mockResolvedValue({
          ok: true,
          userId: "user-1",
          scopes: [],
          tokenName: "test token",
        });
        const args =
          name === "add_question"
            ? questionArgs
            : name === "add_job"
              ? {
                  company: "Example Co",
                  jobTitle: "Engineer",
                  jobDescription:
                    "Build and maintain the core platform end to end.",
                }
              : {
                  jobId: "job-1",
                  matchText:
                    "SCORES: match=70 recommendation=good\n## Overall Fit",
                };
        const client = await connect();
        const result = await client.callTool({ name, arguments: args });
        await client.close();

        expect(result).toEqual({
          content: [
            { type: "text", text: `Insufficient scope. Required: ${scope}` },
          ],
        });
        expect(result).not.toHaveProperty("structuredContent");
        expect(lastToolResult()).not.toHaveProperty("structuredContent");
        expect(handler()).not.toHaveBeenCalled();
      },
    );

    it("validation error", async () => {
      const client = await connect();
      const result = await client.callTool({
        name: "add_question",
        arguments: { question: "What is a closure?", answer: "short" },
      });
      await client.close();

      const content = result.content as Array<{ type: string; text: string }>;
      expect(content).toHaveLength(1);
      expect(content[0].type).toBe("text");
      // SDK-level input validation rejects before the handler. Compared with
      // SDK 1.32.1, the 2.5.0 text changed in two ways: the
      // "MCP error -32602: " prefix is gone, and each issue is written
      // "field: msg" instead of "msg at field" (several issues are joined
      // with ", " instead of newlines). Andre accepted the new text on
      // Dec 14, 2026; see the README MCP section.
      expect(content[0].text).toBe(
        "Input validation error: Invalid arguments for tool add_question: " +
          "answer: answer must be at least 10 characters",
      );
      expect(result.isError).toBe(true);
      expect(result).not.toHaveProperty("structuredContent");
      expect(handleAddQuestion).not.toHaveBeenCalled();
    });
  });

  describe("headers", () => {
    it("ignores an undeclared Mcp-Param-* request header", async () => {
      (handleAddQuestion as any).mockResolvedValue({
        content: [{ type: "text", text: "Question created" }],
      });
      const client = await connect({ "Mcp-Param-Question": "{not-a-match}" });
      const result = await client.callTool({
        name: "add_question",
        arguments: questionArgs,
      });
      await client.close();

      expect(result.content).toEqual([
        { type: "text", text: "Question created" },
      ]);
      expect(handleAddQuestion).toHaveBeenCalledTimes(1);
      // The header must not replace the body argument.
      expect(handleAddQuestion).toHaveBeenCalledWith(
        questionArgs,
        "user-1",
        "test token",
      );
    });

    it("does not let an Mcp-Param-* header override a tool argument", async () => {
      (handleAddQuestion as any).mockResolvedValue({
        content: [{ type: "text", text: "Question created" }],
      });
      const client = await connect({
        "Mcp-Param-Question": "INJECTED",
        "Mcp-Param-Answer": "=?base64?SU5KRUNURUQ=?=",
      });
      await client.callTool({ name: "add_question", arguments: questionArgs });
      await client.close();

      expect(handleAddQuestion).toHaveBeenCalledTimes(1);
      const received = (handleAddQuestion as any).mock.calls[0][0];
      expect(received).toEqual(questionArgs);
      expect(JSON.stringify(received)).not.toContain("INJECTED");
    });

    it("does not let an Mcp-Param-* header grant a missing scope", async () => {
      (resolveMcpToken as any).mockResolvedValue({
        ok: true,
        userId: "user-1",
        scopes: [],
        tokenName: "test token",
      });
      const client = await connect({
        "Mcp-Param-Scopes": "questions:write",
        "Mcp-Param-UserId": "user-2",
      });
      const result = await client.callTool({
        name: "add_question",
        arguments: questionArgs,
      });
      await client.close();

      expect(result.content).toEqual([
        {
          type: "text",
          text: "Insufficient scope. Required: questions:write",
        },
      ]);
      expect(handleAddQuestion).not.toHaveBeenCalled();
    });

    it("does not let an Mcp-Param-* header override save_match_result arguments", async () => {
      (handleSaveMatchResult as any).mockResolvedValue({
        content: [{ type: "text", text: "Match saved for job job-1" }],
      });
      const args = {
        jobId: "job-1",
        matchText: "SCORES: match=70 recommendation=good\n## Overall Fit",
      };
      const client = await connect({ "Mcp-Param-JobId": "job-evil" });
      await client.callTool({ name: "save_match_result", arguments: args });
      await client.close();

      expect(handleSaveMatchResult).toHaveBeenCalledWith(
        args,
        "user-1",
        "test token",
      );
    });

    it("still rejects an invalid token with 401 before the transport runs", async () => {
      (resolveMcpToken as any).mockResolvedValue({
        ok: false,
        status: 401,
        error: "Invalid token",
      });
      await expect(connect()).rejects.toThrow();
      expect(responses.at(-1)?.status).toBe(401);
    });

    it("answers GET with 405", async () => {
      const res = await GET();
      expect(res.status).toBe(405);
    });
  });


  describe("request limits (CVE-2026-111768 fix)", () => {
    const question = {
      question: "What is a closure?",
      answer: "A function together with its captured scope.",
    };

    async function rawCall(body: string, headers: Record<string, string> = {}) {
      const res = await POST(
        new Request("http://localhost:3737/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: "Bearer test-token",
            ...headers,
          },
          body,
        }),
      );
      return { status: res.status, json: JSON.parse(await res.text()) };
    }

    function questionCall(tags: number) {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "add_question",
          // 3 object keys (question, answer, tags) plus one per tag.
          arguments: { ...question, tags: Array(tags).fill("tag") },
        },
      });
    }

    beforeEach(() => {
      (handleAddQuestion as any).mockResolvedValue({
        content: [{ type: "text", text: "Question created" }],
      });
    });

    it("accepts tool arguments with exactly 10,000 elements", async () => {
      const res = await rawCall(questionCall(9_997));
      expect(res.status).toBe(200);
      expect(res.json.result.isError).toBeUndefined();
      expect(handleAddQuestion).toHaveBeenCalledTimes(1);
    });

    it("rejects tool arguments with 10,001 elements before the handler", async () => {
      const res = await rawCall(questionCall(9_998));
      expect(res.status).toBe(200);
      expect(res.json.result.isError).toBe(true);
      expect(res.json.result.content[0].text).toContain(
        "more than the maximum of 10000 elements",
      );
      expect(handleAddQuestion).not.toHaveBeenCalled();
    });

    it("rejects a request body larger than 4 MiB with 413", async () => {
      const limit = 4 * 1024 * 1024;
      const base = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "add_question",
          arguments: { ...question, pad: "" },
        },
      });
      const body = base.replace(
        '"pad":""',
        `"pad":"${"x".repeat(limit + 1 - base.length)}"`,
      );
      expect(Buffer.byteLength(body)).toBe(limit + 1);

      const res = await rawCall(body);
      expect(res.status).toBe(413);
      expect(res.json.error.message).toContain(
        "Request body must not exceed 4194304 bytes",
      );
      expect(handleAddQuestion).not.toHaveBeenCalled();
    });

    it("rejects a body larger than 4 MiB even when Content-Length understates it", async () => {
      const limit = 4 * 1024 * 1024;
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "add_question",
          arguments: { ...question, pad: "x".repeat(limit) },
        },
      });
      expect(Buffer.byteLength(body)).toBeGreaterThan(limit);

      const res = await rawCall(body, { "Content-Length": "100" });
      expect(res.status).toBe(413);
      expect(handleAddQuestion).not.toHaveBeenCalled();
    });

    it("keeps both limits set explicitly in the route source", async () => {
      // The 4 MiB body cap is also the SDK default, so a behavioral test
      // cannot tell an explicit cap from a removed one. Pin the source so a
      // later SDK default change cannot silently drop either limit.
      const source = await readFile(
        path.resolve(__dirname, "../src/app/api/mcp/route.ts"),
        "utf8",
      );
      expect(source).toMatch(/maxToolInputElements:\s*10_000/);
      expect(source).toMatch(/maxRequestBodySize:\s*4 \* 1024 \* 1024/);
    });
  });



  describe("unknown tool", () => {
    it("returns a JSON-RPC -32602 error instead of an isError result", async () => {
      // SDK 1.32.1 answered an unknown tool with a tool result
      // { isError: true, content: "MCP error -32602: Tool <name> not found" }.
      // SDK 2.5.0 answers with a JSON-RPC error instead. See the README
      // MCP section.
      const res = await POST(
        new Request("http://localhost:3737/api/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: "Bearer test-token",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: { name: "no_such_tool", arguments: {} },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const json = JSON.parse(await res.text());
      expect(json).toEqual({
        jsonrpc: "2.0",
        id: 7,
        error: { code: -32602, message: "Tool no_such_tool not found" },
      });
      expect(json).not.toHaveProperty("result");
    });

    it("surfaces the unknown-tool error as a rejected client call", async () => {
      const client = await connect();
      await expect(
        client.callTool({ name: "no_such_tool", arguments: {} }),
      ).rejects.toMatchObject({ code: -32602 });
      await client.close();
    });
  });
});
