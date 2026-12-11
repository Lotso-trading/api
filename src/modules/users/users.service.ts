import type {
    ChangePasswordInput,
    CreateUserInput,
    UpdateNotificationPreferencesInput,
    UpdateProfileInput,
    UpdateUserInput,
    UserProfile,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    ConflictException,
    Inject,
    Injectable,
    NotFoundException,
    Optional,
    UnauthorizedException,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { LOGS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import {
    hashPassword,
    hasUsernameInPassword,
    verifyPassword,
} from "../../common/utils/password.util.ts";
import {
    isMongoDuplicateKeyError,
    mapUserToProfile,
    normalizeNotificationPreferences,
} from "../../common/utils/user-profile.util.ts";
import { type UserDocument, UserModel } from "../../database/schemas/user.schema.ts";
import { AuthService } from "../auth/auth.service.ts";
import type { CreateSystemLogInput, LogsService } from "../logs/logs.service.ts";

export interface UserActor {
    readonly userId?: string;
    readonly username?: string;
}

function toPlainRecord(doc: unknown): Record<string, unknown> {
    if (doc && typeof doc === "object" && "toObject" in doc) {
        const candidate = doc as { toObject?: () => unknown };
        if (typeof candidate.toObject === "function") {
            return candidate.toObject() as Record<string, unknown>;
        }
    }
    return (doc ?? {}) as Record<string, unknown>;
}

@Injectable()
export class UsersService {
    private adminMutationQueue: Promise<void> = Promise.resolve();

    constructor(
        @InjectModel(UserModel.name)
        private readonly userModel: Model<UserDocument>,
        @Optional()
        @Inject(AuthService)
        private readonly authService?: AuthService,
        @Optional()
        @Inject(LOGS_SERVICE_TOKEN)
        private readonly logsService?: Pick<LogsService, "record">
    ) {}

    private withAdminGuardLock<T>(task: () => Promise<T>): Promise<T> {
        const next = this.adminMutationQueue.then(task, task);
        this.adminMutationQueue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    private async safeRecordLog(input: CreateSystemLogInput): Promise<void> {
        if (!this.logsService) return;
        try {
            await this.logsService.record(input);
        } catch (err: unknown) {
            console.warn(
                "[UsersService] Échec d'enregistrement dans LogsService:",
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    private async assertNotLastActiveAdmin(
        existing: Record<string, unknown>,
        userId: string,
        actionLabel: string
    ): Promise<void> {
        if (existing.role !== "ADMIN" || existing.isActive === false) {
            return;
        }
        const otherActiveAdmins = await this.userModel
            .countDocuments({
                _id: { $ne: userId },
                role: "ADMIN",
                isActive: true,
            })
            .exec();
        if (otherActiveAdmins === 0) {
            throw new BadRequestException(
                `Impossible de ${actionLabel} le dernier administrateur actif`
            );
        }
    }

    async listUsers(): Promise<UserProfile[]> {
        const docs = await this.userModel.find({}).sort({ createdAt: 1 }).lean().exec();
        return docs.map((doc) => mapUserToProfile(doc));
    }

    async getUserById(userId: string): Promise<UserProfile> {
        const doc = await this.userModel.findById(userId).lean().exec();
        if (!doc) {
            throw new NotFoundException("Utilisateur introuvable");
        }
        return mapUserToProfile(doc);
    }

    async createUser(dto: CreateUserInput, actor?: UserActor): Promise<UserProfile> {
        if (hasUsernameInPassword(dto.password, dto.username)) {
            throw new BadRequestException(
                "Le mot de passe ne doit pas contenir le nom d'utilisateur"
            );
        }

        const existingByUsername = await this.userModel
            .findOne({ username: dto.username })
            .lean()
            .exec();
        if (existingByUsername) {
            throw new ConflictException(`Le nom d'utilisateur '${dto.username}' est déjà utilisé`);
        }

        if (dto.email) {
            const existingByEmail = await this.userModel
                .findOne({ email: dto.email })
                .lean()
                .exec();
            if (existingByEmail) {
                throw new ConflictException(`L'adresse email '${dto.email}' est déjà utilisée`);
            }
        }

        const passwordHash = await hashPassword(dto.password);
        const createPayload: Record<string, unknown> = {
            username: dto.username,
            displayName: dto.displayName?.trim() || null,
            passwordHash,
            role: dto.role,
            isActive: dto.isActive,
            twoFactorEnabled: false,
            twoFactorSecretEncrypted: null,
            twoFactorBackupCodesHash: [],
            lastUsedTotpStep: null,
            notificationPreferences: {},
            failedLoginAttempts: 0,
            lockedUntil: null,
        };
        if (dto.email) {
            createPayload.email = dto.email;
        }

        let created: Record<string, unknown>;
        try {
            const doc = await this.userModel.create(createPayload);
            created = toPlainRecord(doc);
        } catch (err: unknown) {
            if (isMongoDuplicateKeyError(err)) {
                throw new ConflictException(
                    "Un utilisateur avec cet identifiant ou cette adresse email existe déjà"
                );
            }
            throw err;
        }

        const profile = mapUserToProfile(created);
        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "USER_CREATED",
            message: `Utilisateur '${profile.username}' créé avec le rôle ${profile.role}`,
            actorUserId: actor?.userId,
            actorUsername: actor?.username,
            details: {
                targetUserId: profile.id,
                targetUsername: profile.username,
                role: profile.role,
                isActive: profile.isActive,
            },
        });
        return profile;
    }

    async updateUser(
        userId: string,
        dto: UpdateUserInput,
        actor?: UserActor
    ): Promise<UserProfile> {
        return await this.withAdminGuardLock(async () => {
            const existing = (await this.userModel.findById(userId).lean().exec()) as Record<
                string,
                unknown
            > | null;
            if (!existing) {
                throw new NotFoundException("Utilisateur introuvable");
            }

            const existingUsername = String(existing.username ?? "");
            const nextRole = dto.role ?? existing.role;
            const nextActive = dto.isActive ?? existing.isActive !== false;
            if (nextRole !== "ADMIN" || !nextActive) {
                await this.assertNotLastActiveAdmin(existing, userId, "rétrograder ou désactiver");
            }

            const setFields: Record<string, unknown> = {};
            const unsetFields: Record<string, string> = {};

            if (dto.email === null) {
                unsetFields.email = "";
            } else if (dto.email !== undefined) {
                const emailOwner = await this.userModel
                    .findOne({ _id: { $ne: userId }, email: dto.email })
                    .lean()
                    .exec();
                if (emailOwner) {
                    throw new ConflictException(`L'adresse email '${dto.email}' est déjà utilisée`);
                }
                setFields.email = dto.email;
            }

            if (dto.displayName !== undefined) {
                setFields.displayName = dto.displayName ? dto.displayName.trim() || null : null;
            }
            if (dto.role !== undefined) {
                setFields.role = dto.role;
            }
            if (dto.isActive !== undefined) {
                setFields.isActive = dto.isActive;
            }
            if (dto.password !== undefined) {
                if (hasUsernameInPassword(dto.password, existingUsername)) {
                    throw new BadRequestException(
                        "Le mot de passe ne doit pas contenir le nom d'utilisateur"
                    );
                }
                setFields.passwordHash = await hashPassword(dto.password);
                setFields.failedLoginAttempts = 0;
                setFields.lockedUntil = null;
            }

            const updateOps: Record<string, unknown> = {};
            if (Object.keys(setFields).length > 0) {
                updateOps.$set = setFields;
            }
            if (Object.keys(unsetFields).length > 0) {
                updateOps.$unset = unsetFields;
            }

            if (Object.keys(updateOps).length === 0) {
                return mapUserToProfile(existing);
            }

            let updated: Record<string, unknown> | null;
            try {
                updated = (await this.userModel
                    .findByIdAndUpdate(userId, updateOps, { returnDocument: "after" })
                    .lean()
                    .exec()) as Record<string, unknown> | null;
            } catch (err: unknown) {
                if (isMongoDuplicateKeyError(err)) {
                    throw new ConflictException("Cette adresse email est déjà utilisée");
                }
                throw err;
            }

            if (!updated) {
                throw new NotFoundException("Utilisateur introuvable");
            }

            const roleChanged = dto.role !== undefined && dto.role !== existing.role;
            const disabled = dto.isActive === false;
            const passwordReset = dto.password !== undefined;

            if ((roleChanged || disabled || passwordReset) && this.authService) {
                const reason = passwordReset
                    ? "ADMIN_PASSWORD_RESET"
                    : disabled
                      ? "USER_DISABLED"
                      : "USER_ROLE_CHANGED";
                await this.authService.revokeAllUserSessions(userId, reason);
            }

            const profile = mapUserToProfile(updated);
            await this.safeRecordLog({
                level: "INFO",
                source: "AUTH",
                category: "USER_UPDATED",
                message: `Utilisateur '${profile.username}' mis à jour`,
                actorUserId: actor?.userId,
                actorUsername: actor?.username,
                details: {
                    targetUserId: profile.id,
                    targetUsername: profile.username,
                    role: profile.role,
                    isActive: profile.isActive,
                    passwordReset,
                    roleChanged,
                },
            });
            return profile;
        });
    }

    async deleteUser(userId: string, actor?: UserActor): Promise<{ deleted: true; id: string }> {
        return await this.withAdminGuardLock(async () => {
            const existing = (await this.userModel.findById(userId).lean().exec()) as Record<
                string,
                unknown
            > | null;
            if (!existing) {
                throw new NotFoundException("Utilisateur introuvable");
            }

            await this.assertNotLastActiveAdmin(existing, userId, "supprimer");

            if (this.authService) {
                await this.authService.revokeAllUserSessions(userId, "USER_DELETED");
            }

            await this.userModel.deleteOne({ _id: userId }).exec();

            const targetUsername = String(existing.username ?? userId);
            await this.safeRecordLog({
                level: "WARN",
                source: "AUTH",
                category: "USER_DELETED",
                message: `Utilisateur '${targetUsername}' supprimé`,
                actorUserId: actor?.userId,
                actorUsername: actor?.username,
                details: {
                    targetUserId: userId,
                    targetUsername,
                },
            });

            return { deleted: true, id: userId };
        });
    }

    async updateProfile(userId: string, dto: UpdateProfileInput): Promise<UserProfile> {
        const existing = await this.userModel.findById(userId).lean().exec();
        if (!existing) {
            throw new NotFoundException("Utilisateur introuvable");
        }

        const setFields: Record<string, unknown> = {};
        const unsetFields: Record<string, string> = {};

        if (dto.displayName !== undefined) {
            setFields.displayName = dto.displayName ? dto.displayName.trim() || null : null;
        }
        if (dto.email === null) {
            unsetFields.email = "";
        } else if (dto.email !== undefined) {
            const emailOwner = await this.userModel
                .findOne({ _id: { $ne: userId }, email: dto.email })
                .lean()
                .exec();
            if (emailOwner) {
                throw new ConflictException(`L'adresse email '${dto.email}' est déjà utilisée`);
            }
            setFields.email = dto.email;
        }

        const updateOps: Record<string, unknown> = {};
        if (Object.keys(setFields).length > 0) updateOps.$set = setFields;
        if (Object.keys(unsetFields).length > 0) updateOps.$unset = unsetFields;

        if (Object.keys(updateOps).length === 0) {
            return mapUserToProfile(existing);
        }

        try {
            const updated = await this.userModel
                .findByIdAndUpdate(userId, updateOps, { returnDocument: "after" })
                .lean()
                .exec();
            if (!updated) {
                throw new NotFoundException("Utilisateur introuvable");
            }
            return mapUserToProfile(updated);
        } catch (err: unknown) {
            if (isMongoDuplicateKeyError(err)) {
                throw new ConflictException("Cette adresse email est déjà utilisée");
            }
            throw err;
        }
    }

    async updateNotificationPreferences(
        userId: string,
        dto: UpdateNotificationPreferencesInput
    ): Promise<UserProfile> {
        const existing = (await this.userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!existing) {
            throw new NotFoundException("Utilisateur introuvable");
        }

        const currentPrefs = normalizeNotificationPreferences(existing.notificationPreferences);
        const mergedPrefs = { ...currentPrefs, ...dto };

        const updated = await this.userModel
            .findByIdAndUpdate(
                userId,
                { $set: { notificationPreferences: mergedPrefs } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();
        if (!updated) {
            throw new NotFoundException("Utilisateur introuvable");
        }
        return mapUserToProfile(updated);
    }

    async changePassword(
        userId: string,
        dto: ChangePasswordInput
    ): Promise<{ passwordChanged: true; sessionsRevoked: true }> {
        const existing = (await this.userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!existing) {
            throw new NotFoundException("Utilisateur introuvable");
        }

        const username = String(existing.username ?? "");
        const storedHash = typeof existing.passwordHash === "string" ? existing.passwordHash : "";
        const validCurrent = await verifyPassword(dto.currentPassword, storedHash);
        if (!validCurrent) {
            await this.safeRecordLog({
                level: "WARN",
                source: "AUTH",
                category: "AUTH_PASSWORD_CHANGE_FAILED",
                message: `Échec de changement de mot de passe pour '${username}'`,
                actorUserId: userId,
                actorUsername: username,
            });
            throw new UnauthorizedException("Mot de passe actuel invalide");
        }

        if (dto.newPassword === dto.currentPassword) {
            throw new BadRequestException(
                "Le nouveau mot de passe doit être différent du mot de passe actuel"
            );
        }

        if (hasUsernameInPassword(dto.newPassword, username)) {
            throw new BadRequestException(
                "Le mot de passe ne doit pas contenir votre nom d'utilisateur"
            );
        }

        const nextHash = await hashPassword(dto.newPassword);
        await this.userModel
            .updateOne(
                { _id: userId },
                {
                    $set: {
                        passwordHash: nextHash,
                        failedLoginAttempts: 0,
                        lockedUntil: null,
                    },
                }
            )
            .exec();

        if (this.authService) {
            await this.authService.revokeAllUserSessions(userId, "PASSWORD_CHANGED");
        }

        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_PASSWORD_CHANGED",
            message: `Mot de passe modifié pour '${username}' (toutes les sessions révoquées)`,
            actorUserId: userId,
            actorUsername: username,
        });

        return {
            passwordChanged: true,
            sessionsRevoked: true,
        };
    }
}
