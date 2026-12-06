import { SetMetadata } from "@nestjs/common";

export type AuthRole = "dashboard" | "bot";

export const IS_PUBLIC_KEY = "isPublic";
export const ALLOWED_ROLES_KEY = "allowedRoles";

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
export const AllowedRoles = (...roles: AuthRole[]) => SetMetadata(ALLOWED_ROLES_KEY, roles);
