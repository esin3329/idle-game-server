SELECT json_build_object('balance', balance)::text AS payload FROM bench.wallet WHERE owner = $1::text::uuid;
