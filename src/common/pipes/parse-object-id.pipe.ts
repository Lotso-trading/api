import { BadRequestException, Injectable, type PipeTransform } from "@nestjs/common";

const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;

@Injectable()
export class ParseObjectIdPipe implements PipeTransform<string, string> {
    transform(value: string): string {
        const normalized = typeof value === "string" ? value.trim() : "";
        if (!OBJECT_ID_REGEX.test(normalized)) {
            throw new BadRequestException("Identifiant ObjectId MongoDB invalide");
        }
        return normalized;
    }
}
