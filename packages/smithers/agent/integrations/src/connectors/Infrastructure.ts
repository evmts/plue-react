/**
 * Connector operations for Amazon S3, BigQuery, MySQL, Sentry and Datadog.
 *
 * @since 1.0.0
 */

import { check, type Example, int, list, obj, type Operation, opt, seg, str } from "./Contract.ts"

const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined

const put = (key: string, value: unknown): Readonly<Record<string, unknown>> =>
  value === undefined ? {} : { [key]: value }

/**
 * Read objects, query order reports, inspect issues, or list monitors.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // aws-s3 getObject. In: bucket, key (full object key, no folder selection); optional versionId.
  // Out: bytes (Uint8Array), size; optional contentType, etag, versionId.
  {
    service: "aws-s3",
    name: "getObject",
    kind: "read",
    request: (input) => {
      const bucket = seg(input["bucket"])
      const key = str(input["key"]).split("/").map((part) => seg(part)).join("/")
      const versionId = opt(input["versionId"])
      return {
        method: "GET",
        path: `/${bucket}/${key}`,
        bytes: true,
        ...(versionId === undefined ? {} : { query: { versionId } })
      }
    },
    decode: (reply) => {
      const bytes = reply.body
      check(bytes instanceof Uint8Array)
      const headers = reply.headers ?? {}
      return {
        bytes,
        size: bytes.byteLength,
        ...put("contentType", text(headers["content-type"])),
        ...put("etag", text(headers["etag"])),
        ...put("versionId", text(headers["x-amz-version-id"]))
      }
    }
  },
  // google-bigquery queryOrdersByRegion (jobs.query, fixed read-only report; host supplies defaultDataset).
  // In: projectId, reportDate (YYYY-MM-DD); optional location, maximumBytesBilled (positive integer).
  // Out: jobComplete; optional jobId, location, pageToken; when complete: rows [{ region, orders }], optional totalRows.
  // rows is omitted while the job is still running, so a pending job is never read as zero activity.
  {
    service: "google-bigquery",
    name: "queryOrdersByRegion",
    kind: "read",
    request: (input) => {
      const projectId = seg(input["projectId"])
      const reportDate = str(input["reportDate"])
      check(/^\d{4}-\d{2}-\d{2}$/.test(reportDate))
      const location = opt(input["location"])
      const maxBytes = input["maximumBytesBilled"] === undefined ? undefined : int(input["maximumBytesBilled"])
      check(maxBytes === undefined || maxBytes > 0)
      return {
        method: "POST",
        path: `/bigquery/v2/projects/${projectId}/queries`,
        encoding: "json",
        body: {
          query:
            "SELECT region, COUNT(*) AS orders FROM orders WHERE order_date = @reportDate GROUP BY region ORDER BY region",
          useLegacySql: false,
          parameterMode: "NAMED",
          queryParameters: [
            { name: "reportDate", parameterType: { type: "DATE" }, parameterValue: { value: reportDate } }
          ],
          ...put("location", location),
          ...put("maximumBytesBilled", maxBytes === undefined ? undefined : String(maxBytes))
        }
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const jobComplete = body["jobComplete"]
      check(typeof jobComplete === "boolean")
      const ref = body["jobReference"] === undefined ? {} : obj(body["jobReference"])
      const meta = {
        jobComplete,
        ...put("jobId", text(ref["jobId"])),
        ...put("location", text(ref["location"])),
        ...put("pageToken", text(body["pageToken"]))
      }
      if (!jobComplete) return meta
      const rows = (body["rows"] === undefined ? [] : list(body["rows"])).map((row) => {
        const cells = list(obj(row)["f"])
        const region = obj(cells[0])["v"]
        check(region === null || typeof region === "string")
        return { region, orders: int(Number(str(obj(cells[1])["v"]))) }
      })
      const totalRows = text(body["totalRows"])
      return { ...meta, rows, ...put("totalRows", totalRows === undefined ? undefined : int(Number(totalRows))) }
    }
  },
  // mysql reportRecentPaidOrders (host-defined report, stable newest-first order). In: limit (integer 1..1000).
  // Out: orders (row records as returned by the report; an empty list means no rows matched).
  {
    service: "mysql",
    name: "reportRecentPaidOrders",
    kind: "read",
    request: (input) => {
      const limit = int(input["limit"])
      check(limit >= 1 && limit <= 1000)
      return { method: "REPORT", path: "/recentPaidOrders", body: { limit } }
    },
    decode: (reply, input) => {
      const orders = list(reply.body).map((row) => obj(row))
      check(orders.length <= int(input["limit"]))
      return { orders }
    }
  },
  // sentryio getIssue. In: organization (slug), issueId.
  // Out: id, shortId, title, status; optional permalink, level, count, firstSeen, lastSeen.
  {
    service: "sentryio",
    name: "getIssue",
    kind: "read",
    request: (input) => ({
      method: "GET",
      path: `/api/0/organizations/${seg(input["organization"])}/issues/${seg(input["issueId"])}/`
    }),
    decode: (reply) => {
      const body = obj(reply.body)
      return {
        id: str(body["id"]),
        shortId: str(body["shortId"]),
        title: str(body["title"]),
        status: str(body["status"]),
        ...put("permalink", text(body["permalink"])),
        ...put("level", text(body["level"])),
        ...put("count", text(body["count"])),
        ...put("firstSeen", text(body["firstSeen"])),
        ...put("lastSeen", text(body["lastSeen"]))
      }
    }
  },
  // datadog listMonitors. In: page (integer from 0); optional name (filter text).
  // Out: monitors [{ id, name, overallState }] (an empty list is preserved).
  {
    service: "datadog",
    name: "listMonitors",
    kind: "read",
    request: (input) => {
      const page = int(input["page"])
      check(page >= 0)
      const name = opt(input["name"])
      return {
        method: "GET",
        path: "/api/v1/monitor",
        query: { page: String(page), ...(name === undefined ? {} : { name }) }
      }
    },
    decode: (reply) => ({
      monitors: list(reply.body).map((item) => {
        const monitor = obj(item)
        const name = monitor["name"]
        check(typeof name === "string")
        return { id: int(monitor["id"]), name, overallState: str(monitor["overall_state"]) }
      })
    })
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
    input: { bucket: "report-archive", key: "reviews/may", versionId: "3HL4kqtJlcpXroDTDmJ.rZSpXd3dIbrH" },
    request: {
      method: "GET",
      path: "/report-archive/reviews/may",
      bytes: true,
      query: { versionId: "3HL4kqtJlcpXroDTDmJ.rZSpXd3dIbrH" }
    },
    reply: {
      status: 200,
      body: new Uint8Array([52, 46, 56, 32, 115, 116, 97, 114, 115, 10]),
      headers: {
        "content-type": "text/plain",
        "content-length": "10",
        etag: "\"9b2cf535f27731c974343645a3985328\"",
        "x-amz-version-id": "3HL4kqtJlcpXroDTDmJ.rZSpXd3dIbrH"
      }
    },
    expected: {
      bytes: new Uint8Array([52, 46, 56, 32, 115, 116, 97, 114, 115, 10]),
      size: 10,
      contentType: "text/plain",
      etag: "\"9b2cf535f27731c974343645a3985328\"",
      versionId: "3HL4kqtJlcpXroDTDmJ.rZSpXd3dIbrH"
    }
  },
  {
    input: { projectId: "retail-east", reportDate: "2027-01-12", location: "US", maximumBytesBilled: 100000000 },
    request: {
      method: "POST",
      path: "/bigquery/v2/projects/retail-east/queries",
      encoding: "json",
      body: {
        query:
          "SELECT region, COUNT(*) AS orders FROM orders WHERE order_date = @reportDate GROUP BY region ORDER BY region",
        useLegacySql: false,
        parameterMode: "NAMED",
        queryParameters: [
          { name: "reportDate", parameterType: { type: "DATE" }, parameterValue: { value: "2027-01-12" } }
        ],
        location: "US",
        maximumBytesBilled: "100000000"
      }
    },
    reply: {
      status: 200,
      body: {
        kind: "bigquery#queryResponse",
        jobComplete: true,
        jobReference: { projectId: "retail-east", jobId: "job_Zk3vQ8mT1xYp", location: "US" },
        schema: {
          fields: [
            { name: "region", type: "STRING", mode: "NULLABLE" },
            { name: "orders", type: "INTEGER", mode: "NULLABLE" }
          ]
        },
        totalRows: "2",
        rows: [{ f: [{ v: "East" }, { v: "15" }] }, { f: [{ v: "West" }, { v: "9" }] }],
        cacheHit: false
      },
      headers: { "content-type": "application/json; charset=UTF-8" }
    },
    expected: {
      jobComplete: true,
      jobId: "job_Zk3vQ8mT1xYp",
      location: "US",
      rows: [
        { region: "East", orders: 15 },
        { region: "West", orders: 9 }
      ],
      totalRows: 2
    }
  },
  {
    input: { limit: 2 },
    request: { method: "REPORT", path: "/recentPaidOrders", body: { limit: 2 } },
    reply: {
      status: 200,
      body: [
        { id: 53, amount: "24.00", status: "paid", paid_at: "2027-01-12 09:30:00" },
        { id: 52, amount: "18.50", status: "paid", paid_at: "2027-01-12 09:30:00" }
      ]
    },
    expected: {
      orders: [
        { id: 53, amount: "24.00", status: "paid", paid_at: "2027-01-12 09:30:00" },
        { id: 52, amount: "18.50", status: "paid", paid_at: "2027-01-12 09:30:00" }
      ]
    }
  },
  {
    input: { organization: "acme-retail", issueId: "8102" },
    request: { method: "GET", path: "/api/0/organizations/acme-retail/issues/8102/" },
    reply: {
      status: 200,
      body: {
        id: "8102",
        shortId: "CHECKOUT-3F",
        title: "TypeError: Cannot read properties of undefined (reading 'total')",
        status: "unresolved",
        permalink: "https://acme-retail.sentry.io/issues/8102/",
        level: "error",
        count: "2",
        userCount: 2,
        firstSeen: "2027-01-11T08:14:02Z",
        lastSeen: "2027-01-12T10:02:45Z",
        project: { id: "7", name: "Checkout", slug: "checkout" }
      },
      headers: { "content-type": "application/json" }
    },
    expected: {
      id: "8102",
      shortId: "CHECKOUT-3F",
      title: "TypeError: Cannot read properties of undefined (reading 'total')",
      status: "unresolved",
      permalink: "https://acme-retail.sentry.io/issues/8102/",
      level: "error",
      count: "2",
      firstSeen: "2027-01-11T08:14:02Z",
      lastSeen: "2027-01-12T10:02:45Z"
    }
  },
  {
    input: { page: 0, name: "Checkout latency" },
    request: { method: "GET", path: "/api/v1/monitor", query: { page: "0", name: "Checkout latency" } },
    reply: {
      status: 200,
      body: [
        {
          id: 2081,
          name: "Checkout latency",
          type: "metric alert",
          overall_state: "Alert",
          tags: ["team:checkout"]
        },
        {
          id: 2094,
          name: "Checkout latency",
          type: "metric alert",
          overall_state: "OK",
          tags: ["team:checkout"]
        }
      ],
      headers: { "content-type": "application/json" }
    },
    expected: {
      monitors: [
        { id: 2081, name: "Checkout latency", overallState: "Alert" },
        { id: 2094, name: "Checkout latency", overallState: "OK" }
      ]
    }
  }
]
