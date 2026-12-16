"use client";

import { Info } from "lucide-react";
import type { OpeningFieldDef } from "@/lib/opening-fields";
import { MAX_CUSTOM_FIELD_VALUE_LEN } from "@/lib/submit-custom-fields";
import { ignoreStepKeys } from "@/lib/ignore-step-keys";
import { SpInput, SpSelect } from "@/components/ui";

interface DynamicOpeningFieldsFormProps {
  fields: readonly OpeningFieldDef[];
  values: Record<string, string>;
  disabled: boolean;
  /** 撤回重投且存在附加项时，提醒供应商标书文件与附加唱标项均需重新选择和填写 */
  showWithdrawnReminder?: boolean;
  onChange: (key: string, value: string) => void;
}

/** 供应商投递页动态附加唱标项表单区：按项目配置渲染文本 / 数字 / 下拉选择三类控件 */
export function DynamicOpeningFieldsForm({
  fields,
  values,
  disabled,
  showWithdrawnReminder = false,
  onChange,
}: DynamicOpeningFieldsFormProps) {
  if (fields.length === 0) return null;

  return (
    <>
      {showWithdrawnReminder && (
        <div className="b-alert b-alert--info b-alert--readable mb-4">
          <span className="b-alert-ico"><Info size={15} strokeWidth={2} /></span>
          <div className="b-alert-body">
            <span className="b-alert-title">重新投递时，标书文件与附加唱标项需重新选择和填写</span>
          </div>
        </div>
      )}
      {fields.map((f) => {
        const val = values[f.key] ?? "";
        return (
          <div className="b-form-item" key={f.key}>
            <label className={f.required ? "b-required" : undefined}>{f.label}</label>
            <div className="b-form-content">
              {f.type === "select" ? (
                <SpSelect
                  value={val}
                  disabled={disabled}
                  onChange={(e) => onChange(f.key, e.target.value)}
                >
                  <option value="">{f.required ? `请选择${f.label}` : `选填，请选择${f.label}`}</option>
                  {val && !(f.options ?? []).includes(val) && (
                    <option value={val} disabled>{val}（原选项已失效，请重新选择）</option>
                  )}
                  {(f.options ?? []).map((opt) => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </SpSelect>
              ) : f.type === "number" ? (
                <SpInput
                  type="number"
                  step="any"
                  className="b-inp-no-spin"
                  value={val}
                  disabled={disabled}
                  onKeyDown={ignoreStepKeys}
                  onChange={(e) => onChange(f.key, e.target.value)}
                  placeholder={f.required ? `请输入${f.label}（数字）` : `选填，请输入${f.label}（数字）`}
                />
              ) : (
                <SpInput
                  value={val}
                  maxLength={MAX_CUSTOM_FIELD_VALUE_LEN}
                  disabled={disabled}
                  onChange={(e) => onChange(f.key, e.target.value)}
                  placeholder={f.required ? `请输入${f.label}` : `选填，请输入${f.label}`}
                />
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}
