// MIT License, Copyright (c) 2026 yanlingLabs.
/** The names in the sign-in entry's lines: `app`, who reads the person's browser ("MOSS"); `tool`, what to call again
 *  once they have signed in ("WebFetch"). */
export interface SignInWords { app: string; tool: string }

export const DEFAULT_SIGN_IN_WORDS: SignInWords = { app: 'WebFetch', tool: 'WebFetch' };

export const signInWords = (w: Partial<SignInWords> | undefined): SignInWords => ({ ...DEFAULT_SIGN_IN_WORDS, ...w });
