import { auth } from './firebase';

/**
 * Sends an AI request with a fresh Firebase ID token.
 * The server verifies this token before using the Gemini API key.
 */
export async function authenticatedAIRequest(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Yapay zekâ hizmeti için hesabınızla giriş yapın.');
  }

  const idToken = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${idToken}`);

  return fetch(input, { ...init, headers });
}
