import type { ServiceVersions } from "@lotso-trading/shared";
import { Controller, Get } from "@nestjs/common";
import { Public } from "../../common/decorators/auth.decorator.ts";
import { SystemService } from "./system.service.ts";

@Controller("system")
export class SystemController {
    constructor(private readonly systemService: SystemService) {}

    @Public()
    @Get("versions")
    getVersions(): ServiceVersions {
        return this.systemService.getVersions();
    }
}
