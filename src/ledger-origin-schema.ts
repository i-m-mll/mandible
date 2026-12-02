export const ledgerOriginColumnSql = `request_origin_json TEXT
    CHECK(request_origin_json IS NULL OR (json_valid(request_origin_json) AND json_type(request_origin_json) = 'object'))`;
