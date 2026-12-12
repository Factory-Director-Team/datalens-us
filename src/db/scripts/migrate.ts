import dotenv from 'dotenv';
dotenv.config();

import '../../index';
import {nodekit} from '../../nodekit';
import {registry} from '../../registry';
import {initializeProjects} from '../project-isolation';

if (process.env.PROHIBIT_MIGRATIONS) {
    console.error('Migrations are prohibited in this env!');
    process.exit(1);
}

if (require.main === module) {
    const {db, helpers} = registry.getDbInstance();

    helpers
        .migrateDatabase()
        .then(async () => {
            if (nodekit.config.multitenant) {
                await initializeProjects(db.primary, nodekit.config.projectIds);
            }
            process.exit(0);
        })
        .catch((error) => {
            console.error(error);
            process.exit(1);
        });
}
