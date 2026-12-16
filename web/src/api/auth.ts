import type { CurrentUser } from '@/types/account'
import { ApiError, getJson, postJson } from './client'

// API calls for accounts. /api/auth/* are ASP.NET Core Identity's built-in endpoints; /api/account/* are ours (AccountController).

// The signed-in user, or null when nobody is signed in (the API answers 401).
export async function getCurrentUser(): Promise<CurrentUser | null> {
  try {
    return await getJson<CurrentUser>('/api/account/me')
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null
    throw err
  }
}

// Sign in. useCookies=true asks Identity to set the sign-in cookie (instead of returning a token).
// Throws ApiError 401 with problem.detail 'Failed' (wrong email or password), 'NotAllowed' (email not confirmed), or 'LockedOut'.
export const signIn = (email: string, password: string) => postJson('/api/auth/login?useCookies=true', { email, password })

// The three calls below send email, so the API guards them (Security/AuthEmailGuard.cs): humanToken is the person check's token when the check is on
// (useHumanCheck), and the API refuses with 400 (problem.errors.humanCheck) when it does not pass, or with 429 (problem.detail says how long to wait)
// when too many emails were asked for.
const humanHeader = (humanToken: string | null | undefined): Record<string, string> => (humanToken ? { 'X-Turnstile-Token': humanToken } : {})

// Create an account. Identity then emails a confirmation link. Throws ApiError 400 with problem.errors when the input is not accepted.
export const register = (email: string, password: string, humanToken?: string | null) =>
  postJson('/api/auth/register', { email, password }, humanHeader(humanToken))

// Send the confirmation email again. Succeeds whether or not the account exists, so it does not reveal who has one.
export const resendConfirmation = (email: string, humanToken?: string | null) =>
  postJson('/api/auth/resendConfirmationEmail', { email }, humanHeader(humanToken))

// Ask for a password-reset email (it links to /reset-password). Succeeds whether or not the account exists, so it does not reveal who has one.
export const forgotPassword = (email: string, humanToken?: string | null) => postJson('/api/auth/forgotPassword', { email }, humanHeader(humanToken))

// Set a new password with the code from the reset email. Throws ApiError 400 for an invalid or used code, or a password that breaks the rules.
export const resetPassword = (email: string, resetCode: string, newPassword: string) => postJson('/api/auth/resetPassword', { email, resetCode, newPassword })

// Change the signed-in user's password (My account page). This session stays signed in; others are signed out within a minute.
// Throws ApiError 400 with problem.errors for a wrong current password or a new one that breaks the rules; 429 after too many tries.
export const changePassword = (currentPassword: string, newPassword: string) => postJson('/api/account/password', { currentPassword, newPassword })

// Sign out: the API deletes the sign-in cookie.
export const signOut = () => postJson('/api/account/logout')
