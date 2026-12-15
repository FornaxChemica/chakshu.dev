import { NextRequest } from "next/server";
import { handleTerminalPost } from "../../../../lib/terminal-api";

export async function POST(req: NextRequest) {
  return handleTerminalPost(req);
}
