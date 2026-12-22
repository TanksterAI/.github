import { greeting } from './greeting.ts';

export default {
  async fetch(request): Promise<Response> {
    return new Response(greeting(new URL(request.url).searchParams.get('name')));
  },
} satisfies ExportedHandler;
