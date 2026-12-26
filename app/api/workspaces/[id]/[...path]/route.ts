import { forwardWorkspace } from "@/lib/workspace-proxy";

export const dynamic = "force-dynamic";
async function proxy(req: Request, ctx: { params: Promise<{ id: string; path: string[] }> }) {
  return forwardWorkspace(req, (await ctx.params).id);
}
export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE, proxy as HEAD };
