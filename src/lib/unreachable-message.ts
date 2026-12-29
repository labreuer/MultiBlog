/**
 * What a surface says when a server action threw rather than answered: a lost
 * connection, or a session that has expired. Every surface that catches such
 * a throw (one left to escape an async transition reaches the nearest error
 * boundary and replaces the page) says this, in the slot a refusal would take.
 */
export const UNREACHABLE_MESSAGE = "That didn't reach the server; check that you're still signed in, and try again.";
