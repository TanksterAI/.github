import { greeting } from './greeting.ts';

export default {
  fetch(request): Response {
    return new Response(greeting(new URL(request.url).searchParams.get('name')));
  },
} satisfies ExportedHandler;
