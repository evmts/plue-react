/**
 * Connector operations for Asana, ClickUp, Trello, Confluence and GitLab.
 *
 * @since 1.0.0
 */

import { check, int, list, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation, Reply, Request } from "./Contract.ts"

const ok = (reply: Reply): unknown => {
  check(reply.status >= 200 && reply.status < 300)
  return reply.body
}
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined
const sub = (value: unknown, key: string): unknown =>
  value === null || value === undefined ? undefined : obj(value)[key]
const maybe = (key: string, value: unknown): Fields => value === undefined ? {} : { [key]: value }
const header = (reply: Reply, name: string): string | undefined => {
  if (reply.headers === undefined) return undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(reply.headers)) {
    if (key.toLowerCase() === lower) {
      const hit = typeof value === "string" ? text(value.trim()) : undefined
      if (hit !== undefined) return hit
    }
  }
  return undefined
}
const digits = (value: unknown): string => {
  const id = str(value)
  check(/^\d+$/.test(id))
  return id
}
const natural = (value: unknown): string => {
  const id = int(value)
  check(id > 0)
  return seg(String(id))
}
const pageFormat = (input: Fields): "storage" | "view" => {
  const format = input["bodyFormat"] ?? "storage"
  check(format === "storage" || format === "view")
  return format
}
const commit = (input: Fields): string | undefined => {
  const sha = opt(input["sha"])
  check(sha === undefined || /^[0-9a-f]{40,64}$/.test(sha))
  return sha
}

/**
 * Create tasks, move cards, read a page version, or list merge request pipelines.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // asana createTask. In: workspace, name; optional assignee (numeric gid only, never a name),
  // projects (gid[]), dueOn (YYYY-MM-DD). Out: id, name; optional workspace, assignee, dueOn, url.
  {
    service: "asana",
    name: "createTask",
    kind: "write",
    request: (input) => {
      const assignee = input["assignee"] === undefined ? undefined : digits(input["assignee"])
      const projects = input["projects"] === undefined ? undefined : list(input["projects"]).map(digits)
      const dueOn = opt(input["dueOn"])
      check(dueOn === undefined || /^\d{4}-\d{2}-\d{2}$/.test(dueOn))
      return {
        method: "POST",
        path: "/api/1.0/tasks",
        encoding: "json",
        body: {
          data: {
            workspace: digits(input["workspace"]),
            name: str(input["name"]),
            ...maybe("assignee", assignee),
            ...maybe("projects", projects),
            ...maybe("due_on", dueOn)
          }
        }
      }
    },
    decode: (reply) => {
      const data = obj(obj(ok(reply))["data"])
      return {
        id: str(data["gid"]),
        name: str(data["name"]),
        ...maybe("workspace", text(sub(data["workspace"], "gid"))),
        ...maybe("assignee", text(sub(data["assignee"], "gid"))),
        ...maybe("dueOn", text(data["due_on"])),
        ...maybe("url", text(data["permalink_url"]))
      }
    }
  },
  // clickup createTask. In: listId (positive integer), name; optional assignees (integer[]),
  // dueDate (epoch ms), dueDateTime (boolean, needs dueDate; false means calendar date only).
  // Out: id, name, listId, assignees; optional dueDate with dueDateTime, url.
  {
    service: "clickup",
    name: "createTask",
    kind: "write",
    request: (input) => {
      const assignees = input["assignees"] === undefined ? undefined : list(input["assignees"]).map(int)
      const dueDate = input["dueDate"] === undefined ? undefined : int(input["dueDate"])
      const timed = input["dueDateTime"]
      check(timed === undefined || (typeof timed === "boolean" && dueDate !== undefined))
      return {
        method: "POST",
        path: `/api/v2/list/${natural(input["listId"])}/task`,
        encoding: "json",
        body: {
          name: str(input["name"]),
          ...maybe("assignees", assignees),
          ...(dueDate === undefined ? {} : { due_date: dueDate, due_date_time: timed === true })
        }
      }
    },
    decode: (reply, input) => {
      const task = obj(ok(reply))
      const due = task["due_date"]
      const timed = task["due_date_time"]
      return {
        id: str(task["id"]),
        name: str(task["name"]),
        listId: int(Number(str(sub(task["list"], "id")))),
        assignees: list(task["assignees"] ?? []).map((user) => int(obj(user)["id"])),
        ...(due === null || due === undefined
          ? {}
          : {
            dueDate: int(Number(due)),
            dueDateTime: typeof timed === "boolean" ? timed : input["dueDateTime"] === true
          }),
        ...maybe("url", text(task["url"]))
      }
    }
  },
  // trello moveCard. In: cardId, listId (destination list id); optional position ("top", "bottom"
  // or a positive number). Out: id, listId; optional position, name, url.
  // expectedListId is rejected: one PUT cannot enforce a source list, so the caller reads the card first.
  {
    service: "trello",
    name: "moveCard",
    kind: "write",
    request: (input) => {
      check(input["expectedListId"] === undefined)
      const position = input["position"]
      check(
        position === undefined ||
          position === "top" ||
          position === "bottom" ||
          (typeof position === "number" && Number.isFinite(position) && position > 0)
      )
      return {
        method: "PUT",
        path: `/1/cards/${seg(input["cardId"])}`,
        encoding: "json",
        body: { idList: str(input["listId"]), ...maybe("pos", position) }
      }
    },
    decode: (reply, input) => {
      const card = obj(ok(reply))
      const id = str(card["id"])
      const listId = str(card["idList"])
      check(id === input["cardId"])
      check(listId === input["listId"])
      const pos = card["pos"]
      return {
        id,
        listId,
        ...maybe("position", typeof pos === "number" ? pos : undefined),
        ...maybe("name", text(card["name"])),
        ...maybe("url", text(card["shortUrl"]))
      }
    }
  },
  // confluence readPage (v2). In: pageId (numeric text; page URLs are rejected because the host pins the site);
  // optional bodyFormat ("storage" default, or "view"; v2 has no plain-text format), version (positive integer).
  // Out: id, title, version, format, readable (false means no readable content: flag for review); optional body.
  {
    service: "confluence",
    name: "readPage",
    kind: "read",
    request: (input): Request => {
      const format = pageFormat(input)
      const version = input["version"] === undefined ? undefined : int(input["version"])
      check(version === undefined || version > 0)
      return {
        method: "GET",
        path: `/wiki/api/v2/pages/${seg(digits(input["pageId"]))}`,
        query: version === undefined
          ? { "body-format": format }
          : { "body-format": format, version: String(version) }
      }
    },
    decode: (reply, input) => {
      const page = obj(ok(reply))
      const format = pageFormat(input)
      const id = str(page["id"])
      const version = int(obj(page["version"])["number"])
      check(id === input["pageId"])
      check(input["version"] === undefined || version === input["version"])
      const body = text(sub(sub(page["body"], format), "value"))
      return {
        id,
        title: str(page["title"]),
        version,
        format,
        readable: body !== undefined && body.replace(/<[^>]*>|&nbsp;|&#160;/g, "").trim() !== "",
        ...maybe("body", body)
      }
    }
  },
  // gitlab listMergeRequestPipelines. In: projectId, mergeRequestIid (positive integers); optional sha
  // (full lowercase commit id; keeps only pipelines for that commit so stale results drop out).
  // Out: pipelines, newest first: [{ id, status, sha, url, optional ref }]; optional truncated (true when
  // 100 pipelines were returned before filtering or x-next-page is present), nextPage (from x-next-page).
  {
    service: "gitlab",
    name: "listMergeRequestPipelines",
    kind: "read",
    request: (input) => {
      commit(input)
      return {
        method: "GET",
        path: `/api/v4/projects/${natural(input["projectId"])}/merge_requests/${
          natural(input["mergeRequestIid"])
        }/pipelines`,
        query: { per_page: "100" }
      }
    },
    decode: (reply, input) => {
      const sha = commit(input)
      const returned = list(ok(reply)).map(obj)
      const nextPage = header(reply, "x-next-page")
      const truncated = returned.length >= 100 || nextPage !== undefined
      return {
        pipelines: returned
          .filter((pipeline) => sha === undefined || pipeline["sha"] === sha)
          .map((pipeline) => ({
            id: int(pipeline["id"]),
            status: str(pipeline["status"]),
            sha: str(pipeline["sha"]),
            url: str(pipeline["web_url"]),
            ...maybe("ref", text(pipeline["ref"]))
          })),
        ...maybe("truncated", truncated ? true : undefined),
        ...maybe("nextPage", nextPage)
      }
    }
  }
]

/**
 * Offline requests and replies paired by index with this module’s operations.
 *
 * @since 1.0.0
 * @category examples
 */
export const examples: ReadonlyArray<Example> = [
  {
    input: { workspace: "410", name: "Review quote", assignee: "29", projects: ["77"], dueOn: "2027-01-12" },
    request: {
      method: "POST",
      path: "/api/1.0/tasks",
      encoding: "json",
      body: {
        data: { workspace: "410", name: "Review quote", assignee: "29", projects: ["77"], due_on: "2027-01-12" }
      }
    },
    reply: {
      status: 201,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        data: {
          gid: "851",
          resource_type: "task",
          name: "Review quote",
          completed: false,
          assignee: { gid: "29", resource_type: "user", name: "Lee" },
          due_on: "2027-01-12",
          workspace: { gid: "410", resource_type: "workspace", name: "Sales" },
          projects: [{ gid: "77", resource_type: "project", name: "Quotes" }],
          permalink_url: "https://app.asana.com/0/77/851"
        }
      }
    },
    expected: {
      id: "851",
      name: "Review quote",
      workspace: "410",
      assignee: "29",
      dueOn: "2027-01-12",
      url: "https://app.asana.com/0/77/851"
    }
  },
  {
    input: { listId: 840, name: "Check proofs", assignees: [31], dueDate: 1799625600000 },
    request: {
      method: "POST",
      path: "/api/v2/list/840/task",
      encoding: "json",
      body: { name: "Check proofs", assignees: [31], due_date: 1799625600000, due_date_time: false }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        id: "c91",
        name: "Check proofs",
        status: { status: "to do", type: "open" },
        assignees: [{ id: 31, username: "Dana Ortiz" }],
        due_date: "1799640000000",
        list: { id: "840", name: "Intake" },
        url: "https://app.clickup.com/t/c91"
      }
    },
    expected: {
      id: "c91",
      name: "Check proofs",
      listId: 840,
      assignees: [31],
      dueDate: 1799640000000,
      dueDateTime: false,
      url: "https://app.clickup.com/t/c91"
    }
  },
  {
    input: { cardId: "65a1f0c2d4e5f6a7b8c9d047", listId: "65a1f0c2d4e5f6a7b8c9d0b2", position: "top" },
    request: {
      method: "PUT",
      path: "/1/cards/65a1f0c2d4e5f6a7b8c9d047",
      encoding: "json",
      body: { idList: "65a1f0c2d4e5f6a7b8c9d0b2", pos: "top" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        id: "65a1f0c2d4e5f6a7b8c9d047",
        idBoard: "65a1f0c2d4e5f6a7b8c9d001",
        idList: "65a1f0c2d4e5f6a7b8c9d0b2",
        name: "Launch checklist",
        pos: 8192,
        closed: false,
        shortUrl: "https://trello.com/c/Xk3pQ9aB"
      }
    },
    expected: {
      id: "65a1f0c2d4e5f6a7b8c9d047",
      listId: "65a1f0c2d4e5f6a7b8c9d0b2",
      position: 8192,
      name: "Launch checklist",
      url: "https://trello.com/c/Xk3pQ9aB"
    }
  },
  {
    input: { pageId: "3091" },
    request: {
      method: "GET",
      path: "/wiki/api/v2/pages/3091",
      query: { "body-format": "storage" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        id: "3091",
        status: "current",
        title: "Pricing decision",
        spaceId: "1204",
        version: { number: 7, createdAt: "2026-12-14T09:30:00.000Z", authorId: "5b10ac8d82e05b22cc7d4ef5" },
        body: {
          storage: {
            representation: "storage",
            value:
              "<table><tbody><tr><th>Decision</th><th>Owner</th></tr><tr><td>Raise Pro tier to $49</td><td>Mina</td></tr><tr><td>Keep annual discount at 15%</td><td>Theo</td></tr></tbody></table>"
          }
        },
        _links: { webui: "/spaces/FIN/pages/3091/Pricing+decision" }
      }
    },
    expected: {
      id: "3091",
      title: "Pricing decision",
      version: 7,
      format: "storage",
      readable: true,
      body:
        "<table><tbody><tr><th>Decision</th><th>Owner</th></tr><tr><td>Raise Pro tier to $49</td><td>Mina</td></tr><tr><td>Keep annual discount at 15%</td><td>Theo</td></tr></tbody></table>"
    }
  },
  {
    input: { projectId: 82, mergeRequestIid: 14, sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432" },
    request: {
      method: "GET",
      path: "/api/v4/projects/82/merge_requests/14/pipelines",
      query: { per_page: "100" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: [
        {
          id: 501,
          iid: 37,
          project_id: 82,
          sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
          ref: "refs/merge-requests/14/head",
          status: "running",
          source: "merge_request_event",
          web_url: "https://gitlab.example.com/acme/storefront/-/pipelines/501"
        },
        {
          id: 498,
          iid: 36,
          project_id: 82,
          sha: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
          ref: "refs/merge-requests/14/head",
          status: "success",
          source: "merge_request_event",
          web_url: "https://gitlab.example.com/acme/storefront/-/pipelines/498"
        }
      ]
    },
    expected: {
      pipelines: [
        {
          id: 501,
          status: "running",
          sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
          url: "https://gitlab.example.com/acme/storefront/-/pipelines/501",
          ref: "refs/merge-requests/14/head"
        }
      ]
    }
  }
]
