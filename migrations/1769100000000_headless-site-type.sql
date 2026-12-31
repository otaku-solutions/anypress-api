-- Up Migration
-- The Back Office site type is called Headless now (roles.json key `headless`, was `back-office`). Stores, billing
-- periods and saved choices take the new name. tenants_periods is off while the stores change, so the rename doesn't
-- close a billing period and open another as a change of site type would; the periods are renamed in place instead.
-- A store still on a version built before the rename gets `back-office` from the jobs that send its constants
-- (constantsForRoles in src/tenants.ts), since that version's roles.json has no `headless`.
ALTER TABLE tenants DISABLE TRIGGER tenants_periods;
UPDATE tenants
   SET php_constants = jsonb_set(php_constants, '{ANYPRESS_TENANT_ROLES,value}',
         to_jsonb(regexp_replace(php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value', '(^|,)\s*back-office\s*(?=,|$)', '\1headless', 'g')))
 WHERE coalesce((php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'isPrivate')::boolean, false) = false
   AND php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value' ~ '(^|,)\s*back-office\s*(,|$)';
ALTER TABLE tenants ENABLE TRIGGER tenants_periods;
UPDATE tenant_periods SET site_type = regexp_replace(site_type, '(^|,)\s*back-office\s*(?=,|$)', '\1headless', 'g')
 WHERE site_type ~ '(^|,)\s*back-office\s*(,|$)';
UPDATE template_content SET site_type = 'headless' WHERE site_type = 'back-office';
UPDATE template_previews SET site_type = 'headless' WHERE site_type = 'back-office';
UPDATE demo_drafts SET site_type = 'headless' WHERE site_type = 'back-office';
UPDATE prospect_demos SET site_type = 'headless' WHERE site_type = 'back-office';
UPDATE plugin_choices SET site_types = array_replace(site_types, 'back-office', 'headless') WHERE 'back-office' = ANY (site_types);

-- Down Migration
ALTER TABLE tenants DISABLE TRIGGER tenants_periods;
UPDATE tenants
   SET php_constants = jsonb_set(php_constants, '{ANYPRESS_TENANT_ROLES,value}',
         to_jsonb(regexp_replace(php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value', '(^|,)\s*headless\s*(?=,|$)', '\1back-office', 'g')))
 WHERE coalesce((php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'isPrivate')::boolean, false) = false
   AND php_constants -> 'ANYPRESS_TENANT_ROLES' ->> 'value' ~ '(^|,)\s*headless\s*(,|$)';
ALTER TABLE tenants ENABLE TRIGGER tenants_periods;
UPDATE tenant_periods SET site_type = regexp_replace(site_type, '(^|,)\s*headless\s*(?=,|$)', '\1back-office', 'g')
 WHERE site_type ~ '(^|,)\s*headless\s*(,|$)';
UPDATE template_content SET site_type = 'back-office' WHERE site_type = 'headless';
UPDATE template_previews SET site_type = 'back-office' WHERE site_type = 'headless';
UPDATE demo_drafts SET site_type = 'back-office' WHERE site_type = 'headless';
UPDATE prospect_demos SET site_type = 'back-office' WHERE site_type = 'headless';
UPDATE plugin_choices SET site_types = array_replace(site_types, 'headless', 'back-office') WHERE 'headless' = ANY (site_types);
