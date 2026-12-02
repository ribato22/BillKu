"use client";

import { useState, type ComponentProps } from "react";
import { useTranslations } from "next-intl";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function PasswordInput({ id, ...props }: Omit<ComponentProps<typeof Input>, "type"> & { id: string }) {
  const t = useTranslations("auth.layout");
  const [visible, setVisible] = useState(false);
  const Icon = visible ? EyeOff : Eye;

  return (
    <div className="relative">
      <Input {...props} id={id} type={visible ? "text" : "password"} className="pr-12" />
      <Button
        type="button"
        variant="ghost"
        aria-controls={id}
        aria-label={t(visible ? "hidePassword" : "showPassword")}
        disabled={props.disabled}
        onClick={() => setVisible(!visible)}
        className="absolute inset-y-0 right-0 h-full w-11 text-muted-foreground hover:bg-transparent hover:text-foreground"
      >
        <Icon aria-hidden="true" />
      </Button>
    </div>
  );
}
