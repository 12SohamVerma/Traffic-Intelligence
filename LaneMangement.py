
from ultralytics import YOLO
import cv2
import matplotlib.pyplot as plt

# Load model
model = YOLO('traffic_model_final.pt')

VEHICLE_CLASSES = [1, 2, 3, 5, 7]
coco_names = {1:"bicycle", 2:"car", 3:"motorcycle", 5:"bus", 7:"truck"}
colors = {1:(255,0,0), 2:(0,255,0), 3:(255,165,0), 5:(0,0,255), 7:(255,0,255)}

def get_congestion_level(count):
    if count <= 5:
        return "LOW TRAFFIC"
    elif count <= 15:
        return "MEDIUM TRAFFIC"
    else:
        return "HIGH TRAFFIC"

def prepare_image(img_path):
    img = cv2.imread(img_path)
    if len(img.shape) == 2 or img.shape[2] == 1:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    l, a, b = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8,8))
    l = clahe.apply(l)
    lab = cv2.merge([l, a, b])
    img = cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)
    return img

def predict(image_path):
    img = prepare_image(image_path)
    temp_path = "temp_input.jpg"
    cv2.imwrite(temp_path, img)

    results = model.predict(
        source=temp_path,
        conf=0.2,
        iou=0.3,
        imgsz=1280,
        classes=VEHICLE_CLASSES,
        verbose=False,
        augment=True
    )

    count = len(results[0].boxes)
    level = get_congestion_level(count)

    img_rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    for box in results[0].boxes:
        cls_id = int(box.cls[0])
        x1,y1,x2,y2 = map(int, box.xyxy[0])
        label = coco_names.get(cls_id, "vehicle")
        color = colors.get(cls_id, (255,255,255))
        cv2.rectangle(img_rgb, (x1,y1), (x2,y2), color, 2)
        cv2.putText(img_rgb, label, (x1,y1-5),
                   cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)

    plt.figure(figsize=(10,8))
    plt.imshow(img_rgb)
    plt.title(f"Vehicles: {count} | {level}")
    plt.axis("off")
    plt.show()

    print(f"Vehicles detected: {count}")
    print(f"Congestion Level: {level}")
    return count, level

# Usage - just change image path
predict("your_image.jpg")
