import { invoke } from "@tauri-apps/api/core";

export type User = { id: number; username: string };
export type AuthStatus = { hasUsers: boolean; user: User | null };

export const getAuthStatus = () => invoke<AuthStatus>("auth_status");
export const register = (username: string, password: string) =>
  invoke<User>("register", { username, password });
export const login = (username: string, password: string) =>
  invoke<User>("login", { username, password });
export const logout = () => invoke<void>("logout");
