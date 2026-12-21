import { greeting } from "./greeting.ts";

export default {
  async fetch(request): Promise<Response> {
    const name = new URL(request.url).searchParams.get("name");
    return new Response(greeting(name));
  },
} satisfies ExportedHandler;
