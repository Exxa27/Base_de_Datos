-- Ejecutar después de DDL.sql en la base la_penal.
BEGIN;

CREATE TABLE IF NOT EXISTS public.auditoria_recluso (
    id_auditoria BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- Se conserva el ID histórico aunque se elimine el registro original.
    id_recluso INT NOT NULL,
    campo TEXT NOT NULL CHECK (campo IN ('estatus', 'id_celda')),
    valor_anterior TEXT NOT NULL,
    valor_nuevo TEXT NOT NULL,
    usuario_bd NAME NOT NULL DEFAULT CURRENT_USER,
    cambiado_en TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE OR REPLACE FUNCTION public.registrar_cambio_recluso()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO public.auditoria_recluso (
        id_recluso, campo, valor_anterior, valor_nuevo
    )
    VALUES (
        NEW.id_recluso,
        TG_ARGV[0],
        to_jsonb(OLD) ->> TG_ARGV[0],
        to_jsonb(NEW) ->> TG_ARGV[0]
    );
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS auditar_estatus_recluso ON public.recluso;
CREATE TRIGGER auditar_estatus_recluso
AFTER UPDATE ON public.recluso
FOR EACH ROW
WHEN (OLD.estatus IS DISTINCT FROM NEW.estatus)
EXECUTE FUNCTION public.registrar_cambio_recluso('estatus');

DROP TRIGGER IF EXISTS auditar_celda_recluso ON public.recluso;
CREATE TRIGGER auditar_celda_recluso
AFTER UPDATE ON public.recluso
FOR EACH ROW
WHEN (OLD.id_celda IS DISTINCT FROM NEW.id_celda)
EXECUTE FUNCTION public.registrar_cambio_recluso('id_celda');

COMMIT;
