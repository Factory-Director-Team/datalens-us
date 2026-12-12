import {NextFunction, Request, Response} from '@gravity-ui/expresskit';

export const resolveTenantId = async (req: Request, res: Response, next: NextFunction) => {
    if (req.ctx.config.multitenant) {
        const subject = req.ctx.get('user');
        if (req.routeInfo.private || subject?.type !== 'user' || !subject.project) {
            return res.status(403).send({code: 'PROJECT_ACCESS_DENIED'});
        }
        res.locals.tenantId = subject.project.id;
        return next();
    }
    const {tenantIdOverride} = req.ctx.config;
    res.locals.tenantId = tenantIdOverride;
    next();
};
