import { handleRequest } from "./worker-handler.mjs"
export { PatternsSession } from "./session.ts"

export default {
  fetch(request: Request, env: unknown): Promise<Response> {
    return handleRequest(request, env)
  }
}
