import { greeting } from './greeting.ts';

export default {
  fetch(request): Response {
    const name = new URL(request.url).searchParams.get('name');
    return new Response(greeting(name));
  },
} satisfies ExportedHandler;
